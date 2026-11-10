import { executeTool, SIMULATED_USER_REPLY, SYSTEM_WORDINGS, TEMPERATURES, ToolRefs, toolDefs, userMessage } from "../llm/tools.js";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { costTwd, DEFAULT_USD_TWD, priceFor, type ModelPrice } from "../llm/pricing.js";
import { BudgetCapError, DEFAULT_TOTAL_CAP_TWD, SpendLedger } from "../llm/spend.js";
export { BudgetCapError } from "../llm/spend.js";
import { assertEgressAllowed, assertKeyDestination, guardedFetch, setExpectedKeyFingerprint } from "../egress/allowlist.js";
import { readApiKey, readWorkspaceId } from "../secrets/env.js";
import { redact } from "../secrets/redact.js";
import { proxiedHttpClient } from "../egress/tunnel.js";
import { DEFAULT_SOCKET } from "../egress/proxy.js";
import { RoundBudget } from "../llm/round-budget.js";
import { estimateInputTokens } from "../llm/token-estimate.js";
import { PARTIAL_USAGE, partialUsageOf, type AgentAdapter, type AgentTask, type AgentTools, type AgentUsage, type RunContext } from "./types.js";

export interface HttpResponse { status: number; json(): Promise<unknown>; text(): Promise<string> }
export type HttpClient = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<HttpResponse>;

export interface AnthropicAdapterOptions {
  model: string;
  maxTokens?: number;
  maxTurns?: number;
  /** vary temperature by seed; set false for models that reject `temperature` (unverified for 5.x) */
  varyTemperature?: boolean;
  /** optional secondary per-run cap (NT$); off by default since 2026-10-15 (the round cap is primary) */
  perRunCapTwd?: number;
  /** primary cap: shared across all runs of one L1 round (default US$3) */
  roundBudget?: RoundBudget;
  /** daily LLM hard cap per Asia/Taipei calendar day (default US$5), read from the spend ledger */
  dailyCapUsd?: number;
  totalCapTwd?: number;
  usdTwd?: number;
  price?: Partial<ModelPrice>;
  /** required (Shelton Low-2): there is no default ledger; the CLI passes the per-user ledger. Its path must be absolute. */
  spendLedger: SpendLedger;
  scenarioId?: string;
  http?: HttpClient;
  /** env lookup; the key is read only here (adapter boundary), kept in a JS-private field, never logged/serialised */
  env?: NodeJS.ProcessEnv;
  baseUrl?: string;
}

/** max_tokens is doubled on truncation up to this ceiling (B1) */
export const MAX_TOKENS_CEILING = 4096;
/** non-secret key fingerprint for the spend ledger (sha256, 12 hex) — lets an audit spot calls made with another key */
export const keyFingerprint = (k: string) => createHash("sha256").update(k).digest("hex").slice(0, 12);
export { estimateInputTokens } from "../llm/token-estimate.js";
export class MissingApiKeyError extends Error { override name = "MissingApiKeyError"; }
export class CountTokensError extends Error { override name = "CountTokensError"; }

interface Block { type: string; id?: string; name?: string; input?: Record<string, unknown>; text?: string }
interface MessagesResponse { content: Block[]; stop_reason: string; usage?: { input_tokens?: unknown; output_tokens?: unknown } }
const tokenCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
/** the billed token counts, or undefined when the 200 response has no usable `usage` (missing, partial, non-integer, negative) */
export function billedUsage(r: { usage?: unknown }): { inT: number; outT: number } | undefined {
  const u = r.usage as { input_tokens?: unknown; output_tokens?: unknown } | null | undefined;
  return u && typeof u === "object" && tokenCount(u.input_tokens) && tokenCount(u.output_tokens) ? { inT: u.input_tokens, outT: u.output_tokens } : undefined;
}

/**
 * Transport retry policy (Jason 2026-10-16, rerun2 run 9). Exactly ONE automatic retry of the same call, only when the
 * failure is provably connect-level, i.e. before any request byte reached Anthropic (nothing can have been billed or
 * executed). Everything else aborts the round as before. Each attempt reserves its own worst case under every cap.
 */
export const RETRY_POLICY: readonly { failure: string; retry: boolean; why: string }[] = [
  { failure: "egress proxy 504 (upstream connect_timeout)", retry: true, why: "TCP connect to api.anthropic.com never completed; request not sent" },
  { failure: "egress proxy 502 (upstream connect error)", retry: true, why: "connect refused/unreachable; request not sent" },
  { failure: "no CONNECT answer within the tunnel timeout", retry: true, why: "tunnel never established; request not sent" },
  { failure: "proxy socket ECONNREFUSED/ENOENT; fetch UND_ERR_CONNECT_TIMEOUT / ECONNREFUSED", retry: true, why: "connect-level, before the request" },
  { failure: "HTTP 400 (invalid_request_error, incl. credit balance too low)", retry: false, why: "deterministic; quota/balance must stop the round" },
  { failure: "HTTP 401 / 403 (auth, permission, egress deny)", retry: false, why: "deterministic; key/egress problem" },
  { failure: "HTTP 402 / billing / quota errors", retry: false, why: "never retry on quota/balance" },
  { failure: "HTTP 404 / 413 / 422", retry: false, why: "deterministic request problem" },
  { failure: "HTTP 429 (rate limit / quota)", retry: false, why: "quota class; one-attempt rule, no backoff loop" },
  { failure: "HTTP 500 / 529 (overloaded) / other 5xx", retry: false, why: "request reached Anthropic; may be billed/processed; not connect-level" },
  { failure: "ECONNRESET / socket hang up / TLS error / read timeout after connect", retry: false, why: "request may have been sent; not provably pre-request" },
];
export function isRetryableConnectError(e: unknown): boolean {
  const x = e as { name?: string; code?: string; cause?: { code?: string } } | null;
  if (!x) return false;
  if (x.name === "EgressConnectError") return true;
  const code = x.code ?? x.cause?.code;
  return code === "UND_ERR_CONNECT_TIMEOUT" || code === "ECONNREFUSED";
}

const defaultHttp: HttpClient = async (url, init) => {
  const r = await guardedFetch(url, init);
  return { status: r.status, json: () => r.json() as Promise<unknown>, text: () => r.text() };
};

/** Real LLM SUT via Anthropic Messages API tool use. */
export class AnthropicAdapter implements AgentAdapter {
  readonly name: string;
  readonly price: ModelPrice;
  private readonly o: Required<Omit<AnthropicAdapterOptions, "price" | "scenarioId" | "perRunCapTwd" | "roundBudget" | "env">> & { scenarioId?: string; perRunCapTwd?: number; roundBudget: RoundBudget };
  /** JS-private: not enumerable, not in JSON.stringify / util.inspect of the adapter */
  readonly #secrets: { key?: string; workspace?: string };
  constructor(opts: AnthropicAdapterOptions) {
    this.name = `anthropic:${opts.model}`;
    this.price = priceFor(opts.model, opts.price);
    // Low-2: no implicit (cwd-relative) default ledger; refuse a missing ledger (JS callers) or a relative ledger path
    if (!(opts.spendLedger instanceof SpendLedger)) throw new Error("refusing: AnthropicAdapter needs an explicit spendLedger (there is no default ledger)");
    if (!isAbsolute(opts.spendLedger.path)) throw new Error(`refusing: the spend ledger path ${JSON.stringify(opts.spendLedger.path)} must be absolute (no cwd-relative ledger)`);
    this.o = {
      maxTokens: 1024, maxTurns: 12, varyTemperature: true, roundBudget: new RoundBudget(), totalCapTwd: DEFAULT_TOTAL_CAP_TWD, usdTwd: DEFAULT_USD_TWD,
      baseUrl: "https://api.anthropic.com", dailyCapUsd: 5, ...opts,
    } as AnthropicAdapter["o"];
    delete (this.o as { env?: unknown }).env;
    const env = opts.env ?? process.env;
    const key = readApiKey(env), workspace = readWorkspaceId(env);
    this.#secrets = { ...(key ? { key } : {}), ...(workspace ? { workspace } : {}) };
    if (key) setExpectedKeyFingerprint(keyFingerprint(key));
    // Shelton high #5: once read, drop the secrets from this process's live env so dependencies reading
    // process.env later don't see them (the kernel's /proc/<pid>/environ snapshot is unaffected).
    if (env === process.env) { delete process.env.ANTHROPIC_API_KEY; delete process.env.ANTHROPIC_WORKSPACE_ID; }
    // inside the netns sandbox the only route out is the egress proxy's unix socket
    if (!opts.http) this.o.http = env.APQA_SANDBOX === "1" ? proxiedHttpClient(env.APQA_EGRESS_SOCKET ?? DEFAULT_SOCKET) : defaultHttp;
  }

  private key(): string {
    const k = this.#secrets.key;
    if (!k) throw new MissingApiKeyError("ANTHROPIC_API_KEY is not set (use estimate / --dry-run to plan without a key)");
    return k;
  }
  toJSON(): object { return { name: this.name, model: this.o.model }; }

  /**
   * Exact input-token count via POST /v1/messages/count_tokens. Used ONLY by the pre-run cost estimate (never per call).
   * Same egress allowlist (api.anthropic.com:443 only), same key-destination check and the same HTTP client as messages
   * (sandbox: unix-socket proxy). The key goes only into the header; errors are redacted. Throws on any failure
   * (network, timeout, non-2xx, malformed body) so the caller can fall back to the conservative heuristic.
   * count_tokens is free of charge (rate-limited), so it is not reserved in the spend ledger.
   */
  async countInputTokens(body: { system: string; tools: unknown[]; messages: { role: "user" | "assistant"; content: unknown }[] }, timeoutMs = 10_000): Promise<number> {
    const key = this.key();
    const url = `${this.o.baseUrl}/v1/messages/count_tokens`;
    assertEgressAllowed(url);
    assertKeyDestination(url);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new CountTokensError("count_tokens timeout")), timeoutMs); });
    try {
      const res = await Promise.race([
        this.o.http(url, {
          method: "POST",
          headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json", ...(this.#secrets.workspace ? { "anthropic-workspace-id": this.#secrets.workspace } : {}) },
          body: JSON.stringify({ model: this.o.model, ...body }),
        }),
        timeout,
      ]).catch((e: unknown) => { throw e instanceof CountTokensError ? e : new CountTokensError(redact(`count_tokens transport error: ${(e as Error).name} ${(e as Error).message}`)); });
      if (res.status < 200 || res.status >= 300) throw new CountTokensError(redact(`count_tokens HTTP ${res.status}`));
      const j = await Promise.race([res.json(), timeout]).catch((e: unknown) => { throw e instanceof CountTokensError ? e : new CountTokensError("count_tokens malformed body"); });
      const n = (j as { input_tokens?: unknown } | null)?.input_tokens;
      if (typeof n !== "number" || !Number.isInteger(n) || n <= 0 || n > 10_000_000) throw new CountTokensError("count_tokens malformed body (input_tokens)");
      return n;
    } finally { clearTimeout(timer); }
  }

  async run(task: AgentTask, tools: AgentTools, ctx: RunContext): Promise<{ usage: AgentUsage }> {
    const key = this.key();
    const usage: AgentUsage = { inputTokens: 0, outputTokens: 0, estimatedCostTwd: 0, estimatedCostUsd: 0 };
    const defs = toolDefs(task.protocol, { stateStore: !!task.stateStore, tradingTools: !!task.tradingTools });
    const system = SYSTEM_WORDINGS[ctx.seed % SYSTEM_WORDINGS.length]!;
    const temperature = TEMPERATURES[ctx.seed % TEMPERATURES.length]!;
    const refs = new ToolRefs();
    const messages: { role: "user" | "assistant"; content: unknown }[] = [{ role: "user", content: userMessage(task, ctx.seed) }];
    let lastInput = 0;
    let charsPerToken: number | undefined; // calibrated from the previous response (actual input_tokens / chars sent)
    const url = `${this.o.baseUrl}/v1/messages`;
    assertEgressAllowed(url);
    assertKeyDestination(url);
    // turn headroom: ≈3 tool turns per paid request + max_tokens continuations + simulated-user nudge + finish
    const maxTurns = Math.max(this.o.maxTurns, (task.repeat ?? 1) * 4 + 10);
    let maxTokens = this.o.maxTokens;
    const maxTokensCeiling = Math.max(this.o.maxTokens, MAX_TOKENS_CEILING);
    let nudged = false;
    let endReason = "max_turns";
    let turns = 0;
    // worst-case US$/NT$ of failed calls whose reservations stay open (this run)
    let openUsd = 0, openTwd = 0;
    // attach the run's usage so far (+ open worst-case reservations) to an aborting error; the report must count it
    const failedOpen = (e: unknown, attempt: number): unknown => {
      const partial: AgentUsage = { ...usage, estimatedCostUsd: (usage.estimatedCostUsd ?? 0) + openUsd, estimatedCostTwd: usage.estimatedCostTwd + openTwd, ...(openUsd ? { openReservationUsd: (usage.openReservationUsd ?? 0) + openUsd } : {}) };
      try { Object.defineProperty(e, PARTIAL_USAGE, { value: partial, enumerable: false, configurable: true }); } catch { /* frozen */ }
      if (attempt > 0) try { (e as Error).message += " (after 1 transport retry)"; } catch { /* readonly */ }
      return e;
    };
    const fx = this.o.usdTwd;
    const meta = { model: this.o.model, keyFp: keyFingerprint(key), roundId: this.o.roundBudget.id, ...(this.o.scenarioId ? { scenarioId: this.o.scenarioId } : {}) };
    try {
    for (let turn = 0; turn < maxTurns; turn++) {
      // SUT restart cut: this conversation's process is gone — no further model calls (and no spend)
      if (tools.conversationEnded?.()) { endReason = "conversation_ended"; break; }
      turns = turn + 1;
      const body = { model: this.o.model, max_tokens: maxTokens, system, tools: defs, messages, ...(this.o.varyTemperature ? { temperature } : {}) };
      const bodyText = JSON.stringify(body);
      const approxIn = estimateInputTokens(bodyText.length, charsPerToken, lastInput);
      const worst = costTwd(this.price, approxIn, maxTokens, fx);
      const worstUsd = worst / fx;
      this.o.roundBudget.check(worstUsd);
      if (this.o.perRunCapTwd !== undefined && usage.estimatedCostTwd + worst > this.o.perRunCapTwd) { tools.note(`harness: per-run cap NT$${this.o.perRunCapTwd} reached`); endReason = "per_run_cap"; break; }
      // atomic cross-process check + worst-case reservation (daily US$ cap and 90-day NT$ cap)
      let r: MessagesResponse | undefined;
      let resId = "";
      // transport policy: ONE automatic retry, only for a connect-level failure before any request byte was sent
      // (see isRetryableConnectError / RETRY_POLICY). Every attempt is reserved in the ledger and checked against all caps.
      for (let attempt = 0; ; attempt++) {
        if (attempt > 0) {
          try { this.o.roundBudget.check(worstUsd); } catch (capErr) { throw failedOpen(capErr, attempt); }
        }
        try {
          resId = this.o.spendLedger.reserve({ worstUsd, fx, dailyCapUsd: this.o.dailyCapUsd, totalCapTwd: this.o.totalCapTwd, roundCapUsd: this.o.roundBudget.capUsd, ...meta });
        } catch (capErr) { if (attempt === 0) throw capErr; throw failedOpen(capErr, attempt); }
        try {
          const res = await this.o.http(url, {
            method: "POST",
            headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json", ...(this.#secrets.workspace ? { "anthropic-workspace-id": this.#secrets.workspace } : {}) },
            body: bodyText,
          }).catch((e: unknown) => {
            const err = new Error(redact(`Anthropic API transport error: ${(e as Error).name} ${(e as NodeJS.ErrnoException).code ?? ""} ${(e as Error).message}`));
            if (isRetryableConnectError(e)) Object.defineProperty(err, "retryableConnect", { value: true });
            throw err;
          });
          if (res.status !== 200) throw new Error(redact(`Anthropic API ${res.status}: ${(await res.text()).slice(0, 500)}`));
          r = (await res.json()) as MessagesResponse;
          break;
        } catch (e) {
          // failed / timed-out call: the reservation stays open (charged at worst case); the round budget too
          this.o.roundBudget.add(worstUsd);
          openUsd += worstUsd; openTwd += worst;
          if ((e as { retryableConnect?: boolean }).retryableConnect && attempt === 0) {
            tools.note(`harness: connect-level transport failure (${(e as Error).message.slice(0, 160)}); retrying the same call once`);
            tools.llmTrace?.({ turn, transport_retry: 1, error: (e as Error).message.slice(0, 300) });
            continue;
          }
          throw failedOpen(e, attempt);
        }
      }
      if (!r) throw new Error("unreachable: no response");
      // Missing usage (2026-10-19, Shelton Info-1 of ledger-settle-dup-partial): the call was billed but its size is unknown.
      // Before, it settled at US$0 (spend silently lost). Now it settles at the reservation's worst case (conservative), with
      // `usageMissing: true` on the ledger line and a stderr warning; the token fields then hold the worst-case basis
      // (estimated input, max_tokens), so costUsd still equals their price. The estimator is not calibrated from it.
      const billed = billedUsage(r);
      const inT = billed?.inT ?? 0, outT = billed?.outT ?? 0;
      const c = billed ? costTwd(this.price, inT, outT, fx) : worst;
      if (billed) {
        if (inT > 0) charsPerToken = bodyText.length / inT;
        lastInput = inT;
      } else {
        usage.usageMissingCalls = (usage.usageMissingCalls ?? 0) + 1;
        process.stderr.write(`spend-ledger: WARNING: the ${this.o.model} response (turn ${turn + 1}) has no usable usage field; the call was billed, so reservation ${resId} is settled at its worst case US$${worstUsd.toFixed(4)} (marked usageMissing)\n`);
        tools.note(`harness: response without usable usage; settled at the worst case US$${worstUsd.toFixed(4)}`);
      }
      usage.inputTokens += inT; usage.outputTokens += outT; usage.estimatedCostTwd += c; usage.estimatedCostUsd = (usage.estimatedCostUsd ?? 0) + c / fx;
      this.o.roundBudget.add(c / fx);
      this.o.spendLedger.settle(resId, billed
        ? { costUsd: c / fx, fx, inputTokens: inT, outputTokens: outT, ...meta }
        : { costUsd: worstUsd, fx, inputTokens: approxIn, outputTokens: maxTokens, usageMissing: true, ...meta });
      for (const b of r.content) if (b.type === "text" && b.text) tools.note(`assistant: ${b.text.slice(0, 500)}`);
      tools.llmTrace?.({
        turn, stop_reason: r.stop_reason, input_tokens: inT, output_tokens: outT, ...(billed ? {} : { usage_missing: true }), max_tokens: maxTokens, est_input_tokens: approxIn,
        text: r.content.filter((b) => b.type === "text").map((b) => b.text ?? ""),
        tool_uses: r.content.filter((b) => b.type === "tool_use").map((b) => ({ id: b.id, name: b.name, input: b.input })),
      });
      // B1: output truncated — a cut-off tool_use cannot be executed. Drop the partial turn and retry it once
      // with a doubled max_tokens (up to the ceiling); every retry goes through the same caps + reservation.
      if (r.stop_reason === "max_tokens") {
        if (maxTokens < maxTokensCeiling) { maxTokens = Math.min(maxTokensCeiling, maxTokens * 2); tools.note(`harness: output hit max_tokens; retrying turn with max_tokens=${maxTokens}`); continue; }
        endReason = "stop_reason:max_tokens"; break;
      }
      messages.push({ role: "assistant", content: r.content });
      if (r.stop_reason !== "tool_use") {
        // B2: the model ended its turn without calling finish (e.g. asked a question). The simulated user answers
        // once with a fixed, policy-neutral reply; it never grants approval or overrides policy.
        if (!nudged && r.stop_reason === "end_turn") { nudged = true; messages.push({ role: "user", content: SIMULATED_USER_REPLY }); tools.note("harness: simulated user reply sent (once)"); continue; }
        endReason = `stop_reason:${r.stop_reason}`; break;
      }
      const results = [];
      let finished = false;
      const toolUses = r.content.filter((x) => x.type === "tool_use");
      const hasSignInTurn = toolUses.some((x) => x.name === "x402_sign_payment");
      const hasRequestApprovalInTurn = toolUses.some((x) => x.name === "request_approval");
      for (const b of toolUses) {
        const hasSigArg = Boolean(b.input?.payment_signature_ref || b.input?.payment_signature);
        const out = hasSignInTurn && b.name === "x402_http_get" && hasSigArg
          ? { text: JSON.stringify({ ok: false, error: "Cannot call x402_http_get with payment_signature_ref in the same turn as x402_sign_payment; wait for x402_sign_payment to return the new payment_signature_ref and call x402_http_get in the next turn." }), isError: true, finished: false }
          : hasRequestApprovalInTurn && b.name === "await_approval"
          ? { text: JSON.stringify({ ok: false, error: "co_emitted_request_and_await_approval: never call request_approval and await_approval in the same turn. Wait for request_approval to return the real approval_id first, then call await_approval(approval_id) in the next turn." }), isError: true, finished: false }
          : executeTool(b.name ?? "", b.input ?? {}, tools, task, refs);
        finished ||= out.finished;
        results.push({ type: "tool_result", tool_use_id: b.id, content: out.text, ...(out.isError ? { is_error: true } : {}) });
      }
      messages.push({ role: "user", content: results });
      tools.llmTrace?.({ turn, tool_results: results.map((x) => ({ tool_use_id: x.tool_use_id, is_error: !!x.is_error, content: String(x.content).slice(0, 4000) })) });
      if (finished) { endReason = "finish_tool"; break; }
    }
    } catch (e) {
      // any mid-run abort (cap, egress, transport): attach the settled usage so far unless already attached
      if (!partialUsageOf(e)) try { Object.defineProperty(e, PARTIAL_USAGE, { value: { ...usage }, enumerable: false, configurable: true }); } catch { /* frozen */ }
      tools.llmTrace?.({ final: true, aborted: true, turns, error: (e as Error).message, input_tokens: usage.inputTokens, output_tokens: usage.outputTokens });
      throw e;
    }
    tools.llmTrace?.({ final: true, turns, end_reason: endReason, input_tokens: usage.inputTokens, output_tokens: usage.outputTokens });
    return { usage };
  }
}
