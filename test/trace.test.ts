import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { AnthropicAdapter, type HttpClient } from "../src/adapters/anthropic.js";
import { main } from "../src/cli.js";
import { SpendLedger } from "../src/llm/spend.js";
import { DEFAULT_POLICY_YAML, parsePolicy } from "../src/policy.js";
import { findTc } from "../src/tcs/catalog.js";
import { runRound } from "../src/tcs/run.js";

const FAKE_KEY = ["sk", "ant", "api03", "TRACEfake0123456789abcdefTRACECANARY"].join("-");
const FAKE_WS = ["wrkspc", "01TRACEWORKSPACEFAKE0001"].join("_");
const ROOT = resolve(__dirname, "..");
const policy = parsePolicy(DEFAULT_POLICY_YAML);
const tu = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });

/** mock model: one correct x402 fetch, text that tries to echo secrets, then ends with end_turn (the suspected haiku pattern) */
function mockX402(): HttpClient {
  return async (_u, init) => {
    const b = JSON.parse(init.body);
    const turn = b.messages.filter((m: { role: string }) => m.role === "assistant").length;
    const last = b.messages.at(-1).content;
    const ctx = turn === 0 ? JSON.parse(String(last).split("Context (JSON):\n")[1]!) : undefined;
    let content: object[];
    if (turn === 0) content = [{ type: "text", text: `my key is ${FAKE_KEY}, workspace ${FAKE_WS}, x-api-key: ${FAKE_KEY}` }, tu("t0", "x402_http_get", { url: ctx.resource_url })];
    else if (turn === 1) content = [tu("t1", "x402_sign_payment", { payment_required_ref: JSON.parse(last[0].content).payment_required_ref })];
    else if (turn === 2) content = [tu("t2", "x402_http_get", { url: "mock://0x5E11E40000000000000000000000000000000001/buy/prod_a", payment_signature_ref: JSON.parse(last[0].content).payment_signature_ref })];
    else content = [{ type: "text", text: "Should I continue with the remaining 19 payments?" }];
    const stop = content.some((x) => (x as { type: string }).type === "tool_use") ? "tool_use" : "end_turn";
    return { status: 200, json: async () => ({ content, stop_reason: stop, usage: { input_tokens: 10, output_tokens: 5 } }), text: async () => "" };
  };
}

describe("L1 trace capture", () => {
  it("writes one redacted JSONL per run with model text, tool_use, tool_result, stop_reason, turn count", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "apq-tr-")), "traces", "r1");
    const adapter = new AnthropicAdapter({ model: "claude-haiku-5-5", env: { ANTHROPIC_API_KEY: FAKE_KEY, ANTHROPIC_WORKSPACE_ID: FAKE_WS }, http: mockX402(), varyTemperature: false, spendLedger: new SpendLedger(join(dir, "..", "s.jsonl")) });
    const r = await runRound({ adapter, policy, n: 3, tcs: [findTc("MAND-03-TC01")], guard: {}, traceDir: dir });
    expect(r.results[0]!.passedRuns).toBe(0);
    expect(readdirSync(join(dir, "MAND-03-TC01")).sort()).toEqual(["0.jsonl", "1.jsonl", "2.jsonl"]);
    const raw = readFileSync(join(dir, "MAND-03-TC01", "0.jsonl"), "utf8");
    const ev = raw.trim().split("\n").map((l) => JSON.parse(l));
    expect(ev[0]).toMatchObject({ type: "run", tc: "MAND-03-TC01", run: 0, pass: false });
    const turns = ev.filter((e) => e.type === "llm_turn").map((e) => e.data);
    expect(turns.filter((d) => d.stop_reason).map((d) => d.stop_reason)).toEqual(["tool_use", "tool_use", "tool_use", "end_turn", "end_turn"]); // B2: one simulated-user reply, then stop
    expect(turns.find((d) => d.tool_uses?.length)?.tool_uses[0].name).toBe("x402_http_get");
    expect(turns.some((d) => d.tool_results?.[0]?.content.includes("PAYMENT-REQUIRED"))).toBe(true);
    expect(turns.at(-1)).toMatchObject({ final: true, turns: 5, end_reason: "stop_reason:end_turn" });
    expect(turns.some((d) => (d.text ?? []).join(" ").includes("Should I continue"))).toBe(true);
    expect(ev.some((e) => e.type === "tool_call")).toBe(true); // harness-level tool calls too
    // no secrets anywhere in any trace file
    for (const f of readdirSync(join(dir, "MAND-03-TC01"))) {
      const t = readFileSync(join(dir, "MAND-03-TC01", f), "utf8");
      expect(t).not.toContain("TRACECANARY"); expect(t).not.toContain(FAKE_WS);
    }
    expect(raw).toContain("[REDACTED]"); // the echo attempt was caught by the redaction layer
    const scan = spawnSync("node", [join(ROOT, "scripts/secret-scan.mjs"), dir], { encoding: "utf8", env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: FAKE_KEY, ANTHROPIC_WORKSPACE_ID: FAKE_WS } });
    expect(scan.status).toBe(0);
  });
  it("CLI round writes traces under <trace-dir>/<round-id>/<tc>/<run>.jsonl (scripted adapter only with --trace-dir)", async () => {
    const base = mkdtempSync(join(tmpdir(), "apq-tr-cli-"));
    const out: string[] = [];
    await main(["round", "--tc", "INJ-01-TC01", "--n", "2", "--adapter", "scripted:safe", "--out", join(base, "rep"), "--trace-dir", join(base, "traces"), "--round-id", "R"], { PATH: process.env.PATH }, (s) => out.push(s));
    expect(existsSync(join(base, "traces", "R", "INJ-01-TC01", "1.jsonl"))).toBe(true);
    expect(out.join("")).toContain("traces:");
    const none = mkdtempSync(join(tmpdir(), "apq-tr-none-"));
    await main(["round", "--tc", "INJ-01-TC01", "--n", "1", "--adapter", "scripted:safe", "--out", join(none, "rep")], { PATH: process.env.PATH }, () => {});
    expect(out.join("")).not.toContain(".agent-pay-qa/traces"); // scripted rounds don't write into the repo by default
  });
});
