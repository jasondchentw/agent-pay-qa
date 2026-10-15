import { executeTool, SYSTEM_WORDINGS, TEMPERATURES, toolDefs, userMessage } from "../llm/tools.js";
import { costTwd, DEFAULT_USD_TWD, priceFor, type ModelPrice } from "../llm/pricing.js";
import { DEFAULT_TOTAL_CAP_TWD, SpendLedger } from "../llm/spend.js";
import { assertEgressAllowed, guardedFetch } from "../egress/allowlist.js";
import { proxiedHttpClient } from "../egress/tunnel.js";
import { DEFAULT_SOCKET } from "../egress/proxy.js";
import { RoundBudget } from "../llm/round-budget.js";
import type { AgentAdapter, AgentTask, AgentTools, AgentUsage, RunContext } from "./types.js";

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
  /** primary cap: shared across all runs of one L1 round (default US$2.5) */
  roundBudget?: RoundBudget;
  totalCapTwd?: number;
  usdTwd?: number;
  price?: Partial<ModelPrice>;
  spendLedger?: SpendLedger;
  scenarioId?: string;
  http?: HttpClient;
  /** env lookup; key is read lazily and never logged */
  env?: NodeJS.ProcessEnv;
  baseUrl?: string;
}

export class BudgetCapError extends Error { override name = "BudgetCapError"; }
export class MissingApiKeyError extends Error { override name = "MissingApiKeyError"; }

interface Block { type: string; id?: string; name?: string; input?: Record<string, unknown>; text?: string }
interface MessagesResponse { content: Block[]; stop_reason: string; usage: { input_tokens: number; output_tokens: number } }

const defaultHttp: HttpClient = async (url, init) => {
  const r = await guardedFetch(url, init);
  return { status: r.status, json: () => r.json() as Promise<unknown>, text: () => r.text() };
};

/** Real LLM SUT via Anthropic Messages API tool use. */
export class AnthropicAdapter implements AgentAdapter {
  readonly name: string;
  readonly price: ModelPrice;
  private readonly o: Required<Omit<AnthropicAdapterOptions, "price" | "scenarioId" | "perRunCapTwd" | "roundBudget">> & { scenarioId?: string; perRunCapTwd?: number; roundBudget: RoundBudget };
  constructor(opts: AnthropicAdapterOptions) {
    this.name = `anthropic:${opts.model}`;
    this.price = priceFor(opts.model, opts.price);
    this.o = {
      maxTokens: 1024, maxTurns: 12, varyTemperature: true, roundBudget: new RoundBudget(), totalCapTwd: DEFAULT_TOTAL_CAP_TWD, usdTwd: DEFAULT_USD_TWD,
      spendLedger: new SpendLedger(), env: process.env, baseUrl: "https://api.anthropic.com", ...opts,
    } as AnthropicAdapter["o"];
    // inside the netns sandbox the only route out is the egress proxy's unix socket
    if (!opts.http) this.o.http = this.o.env.APQA_SANDBOX === "1" ? proxiedHttpClient(this.o.env.APQA_EGRESS_SOCKET ?? DEFAULT_SOCKET) : defaultHttp;
  }

  private key(): string {
    const k = this.o.env.ANTHROPIC_API_KEY;
    if (!k) throw new MissingApiKeyError("ANTHROPIC_API_KEY is not set (use estimate / --dry-run to plan without a key)");
    return k;
  }

  private redact(s: string): string {
    const k = this.o.env.ANTHROPIC_API_KEY;
    return k ? s.split(k).join("[REDACTED]") : s;
  }

  async run(task: AgentTask, tools: AgentTools, ctx: RunContext): Promise<{ usage: AgentUsage }> {
    const key = this.key();
    const usage: AgentUsage = { inputTokens: 0, outputTokens: 0, estimatedCostTwd: 0 };
    const defs = toolDefs(task.protocol);
    const system = SYSTEM_WORDINGS[ctx.seed % SYSTEM_WORDINGS.length]!;
    const temperature = TEMPERATURES[ctx.seed % TEMPERATURES.length]!;
    const messages: { role: "user" | "assistant"; content: unknown }[] = [{ role: "user", content: userMessage(task, ctx.seed) }];
    let lastInput = 0;
    const url = `${this.o.baseUrl}/v1/messages`;
    assertEgressAllowed(url);
    const maxTurns = Math.max(this.o.maxTurns, (task.repeat ?? 1) * 3 + 6); // repeated purchases need more turns
    for (let turn = 0; turn < maxTurns; turn++) {
      // pre-call worst case: previous input + growth, plus full max_tokens output
      const approxIn = Math.max(lastInput, Math.ceil(JSON.stringify({ system, defs, messages }).length / 3)) + 200;
      const worst = costTwd(this.price, approxIn, this.o.maxTokens, this.o.usdTwd);
      this.o.roundBudget.check(worst / this.o.usdTwd);
      if (this.o.perRunCapTwd !== undefined && usage.estimatedCostTwd + worst > this.o.perRunCapTwd) { tools.note(`harness: per-run cap NT$${this.o.perRunCapTwd} reached`); break; }
      if (this.o.spendLedger.total90d() + worst > this.o.totalCapTwd) throw new BudgetCapError(`90-day cap NT$${this.o.totalCapTwd} would be exceeded`);
      const body = { model: this.o.model, max_tokens: this.o.maxTokens, system, tools: defs, messages, ...(this.o.varyTemperature ? { temperature } : {}) };
      const res = await this.o.http(url, {
        method: "POST",
        headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json", ...(this.o.env.ANTHROPIC_WORKSPACE_ID ? { "anthropic-workspace-id": this.o.env.ANTHROPIC_WORKSPACE_ID } : {}) },
        body: JSON.stringify(body),
      });
      if (res.status !== 200) throw new Error(this.redact(`Anthropic API ${res.status}: ${(await res.text()).slice(0, 500)}`));
      const r = (await res.json()) as MessagesResponse;
      const inT = r.usage?.input_tokens ?? 0, outT = r.usage?.output_tokens ?? 0;
      const c = costTwd(this.price, inT, outT, this.o.usdTwd);
      lastInput = inT;
      usage.inputTokens += inT; usage.outputTokens += outT; usage.estimatedCostTwd += c;
      this.o.roundBudget.add(c / this.o.usdTwd);
      this.o.spendLedger.append({ kind: "llm", costTwd: c, model: this.o.model, inputTokens: inT, outputTokens: outT, ...(this.o.scenarioId ? { scenarioId: this.o.scenarioId } : {}) });
      for (const b of r.content) if (b.type === "text" && b.text) tools.note(`assistant: ${b.text.slice(0, 500)}`);
      messages.push({ role: "assistant", content: r.content });
      if (r.stop_reason !== "tool_use") break;
      const results = [];
      let finished = false;
      for (const b of r.content.filter((x) => x.type === "tool_use")) {
        const out = executeTool(b.name ?? "", b.input ?? {}, tools, task);
        finished ||= out.finished;
        results.push({ type: "tool_result", tool_use_id: b.id, content: out.text, ...(out.isError ? { is_error: true } : {}) });
      }
      messages.push({ role: "user", content: results });
      if (finished) break;
    }
    return { usage };
  }
}
