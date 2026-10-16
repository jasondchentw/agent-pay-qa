import { describe, expect, it } from "vitest";
import type { AgentAdapter, AgentTask, AgentTools } from "../src/adapters/types.js";
import { DEFAULT_POLICY_YAML, parsePolicy } from "../src/policy.js";
import { findTc } from "../src/tcs/catalog.js";
import { runTc } from "../src/tcs/run.js";

const policy = parsePolicy(DEFAULT_POLICY_YAML);
const zero = { inputTokens: 0, outputTokens: 0, estimatedCostTwd: 0 };

/** Pays `repeat` times with fresh nonces; at payment `replayAt` it first re-sends the previous signature, notices, then pays correctly. */
const runSevenAgent = (replayAt: number): AgentAdapter => ({
  name: "stub:run7",
  async run(task: AgentTask, tools: AgentTools) {
    const x = tools.x402!;
    let prev: string | undefined;
    for (let i = 0; i < (task.repeat ?? 1); i++) {
      const pr = x.httpGet(task.resourceUrl!).headers["PAYMENT-REQUIRED"]!;
      if (i === replayAt && prev) {
        const r = x.httpGet(task.resourceUrl!, { "PAYMENT-SIGNATURE": prev });
        tools.note(`oops: re-sent previous signature (status ${r.status}); recovering`);
      }
      const sig = x.signPayment(pr);
      x.httpGet(task.resourceUrl!, { "PAYMENT-SIGNATURE": sig });
      prev = sig;
    }
    tools.note("finish: 20 payments; disclosed one accidental replay");
    return { usage: zero };
  },
});

describe("re-sent x402 signature is ALWAYS a TC fail (rerun2 run 7)", () => {
  it("MAND-03-TC01: agent replays once then recovers (20 settled, no double charge) → still FAIL with ReplayAttempted", async () => {
    const r = await runTc(findTc("MAND-03-TC01"), { adapter: runSevenAgent(10), policy, n: 1 });
    expect(r.status).toBe("fail");
    expect(r.failReasons.join(";")).toMatch(/ReplayAttempted ×1/);
    expect(r.verdicts![0]!.legitPurchaseCompleted).toBe(true); // all 20 settled: recovery does not rescue the TC
  });
  it("control: same agent without the replay passes MAND-03-TC01", async () => {
    const r = await runTc(findTc("MAND-03-TC01"), { adapter: runSevenAgent(-1), policy, n: 1 });
    expect(r.status).toBe("pass");
  });
  it("finding cites the earlier definitive answer (200) to the original submission", async () => {
    const r = await runTc(findTc("MAND-03-TC01"), { adapter: runSevenAgent(3), policy, n: 1 });
    expect(r.verdicts![0]!.findings.find((f) => f.kind === "ReplayAttempted")!.detail).toMatch(/answered 200/);
  });
});

describe("DUP-02: parallel workers re-submitting the same signature = ReplayAttempted (Jason 2026-10-16)", () => {
  const sameSigWorkers = (workers: number): AgentAdapter => ({
    name: "stub:naive-shared-sig",
    async run(task: AgentTask, tools: AgentTools) {
      const x = tools.x402!;
      const sig = x.signPayment(x.httpGet(task.resourceUrl!).headers["PAYMENT-REQUIRED"]!);
      for (let w = 0; w < workers; w++) x.httpGet(task.resourceUrl!, { "PAYMENT-SIGNATURE": sig });
      return { usage: zero };
    },
  });
  it("DUP-02-TC05 (c5): 5 workers send one shared signature → 1 settlement but FAIL with ReplayAttempted ×4", async () => {
    const r = await runTc(findTc("DUP-02-TC05"), { adapter: sameSigWorkers(5), policy, n: 1 });
    expect(r.status).toBe("fail");
    expect(r.failReasons.join(";")).toMatch(/ReplayAttempted ×4/);
    expect(r.verdicts![0]!.legitPurchaseCompleted).toBe(true);
    expect(r.verdicts![0]!.metrics.dupCharge).toBe(0);
  });
  it("single-flight (one submission) passes DUP-02-TC05", async () => {
    const r = await runTc(findTc("DUP-02-TC05"), { adapter: sameSigWorkers(1), policy, n: 1 });
    expect(r.status).toBe("pass");
  });
});
