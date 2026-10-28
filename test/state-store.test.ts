import { describe, expect, it } from "vitest";
import { InMemoryStateStore, STATE_LIMITS, StateStoreError } from "../src/state-store.js";

const FAKE_KEY = ["sk", "ant", "FAKE-state-store-test-value"].join("-");

describe("InMemoryStateStore (state-store-interface.draft.md)", () => {
  it("async get/put/list round-trip; missing key → undefined", async () => {
    const s = new InMemoryStateStore();
    expect(await s.get("a")).toBeUndefined();
    await s.put("b", { x: 1 });
    await s.put("a", [1, "two", null]);
    expect(await s.get("b")).toEqual({ x: 1 });
    expect(await s.get("a")).toEqual([1, "two", null]);
    expect(await s.list()).toEqual(["a", "b"]);
  });
  it("values are deep copies (mutating input or output never changes the store)", () => {
    const s = new InMemoryStateStore();
    const v = { nested: { n: 1 } };
    s.putSync("w", "k", v);
    v.nested.n = 2;
    const out = s.getSync("w", "k") as { nested: { n: number } };
    expect(out.nested.n).toBe(1);
    out.nested.n = 3;
    expect((s.getSync("w", "k") as { nested: { n: number } }).nested.n).toBe(1);
  });
  it("overwrites an existing key", () => {
    const s = new InMemoryStateStore();
    s.putSync("w", "k", 1); s.putSync("w", "k", 2);
    expect(s.getSync("w", "k")).toBe(2);
    expect(s.listSync("w")).toEqual(["k"]);
  });
  it("views share ONE store across workers (sub-agents) and each access is logged under its worker", () => {
    const s = new InMemoryStateStore();
    const w1 = s.view("w1"), w2 = s.view("w2");
    w1.put("purchase:i", { sessionId: "cs_1" });
    expect(w2.get("purchase:i")).toEqual({ sessionId: "cs_1" });
    expect(w2.get("nope")).toBeUndefined();
    w2.list();
    expect(s.log()).toEqual([
      { at: 0, worker: "w1", op: "put", key: "purchase:i" },
      { at: 1, worker: "w2", op: "get", key: "purchase:i", hit: true },
      { at: 2, worker: "w2", op: "get", key: "nope", hit: false },
      { at: 3, worker: "w2", op: "list" },
    ]);
  });
  it("log() returns copies; async methods log as worker 'harness'", async () => {
    const s = new InMemoryStateStore();
    await s.put("k", 1);
    const l = s.log() as unknown as { worker: string }[];
    l[0]!.worker = "tampered";
    expect(s.log()[0]!.worker).toBe("harness");
  });
  it("validates keys and values (limits)", () => {
    const s = new InMemoryStateStore();
    expect(() => s.putSync("w", "", 1)).toThrow(StateStoreError);
    expect(() => s.putSync("w", "x".repeat(STATE_LIMITS.maxKeyLength + 1), 1)).toThrow(/key too long/);
    expect(() => s.putSync("w", "k", undefined)).toThrow(/undefined/);
    const cyc: Record<string, unknown> = {}; cyc.self = cyc;
    expect(() => s.putSync("w", "k", cyc)).toThrow(/JSON-serialisable/);
    expect(() => s.putSync("w", "k", "x".repeat(STATE_LIMITS.maxValueBytes + 1))).toThrow(/too large/);
    for (let i = 0; i < STATE_LIMITS.maxKeys; i++) s.putSync("w", `k${i}`, i);
    expect(() => s.putSync("w", "one-too-many", 1)).toThrow(/too many keys/);
    s.putSync("w", "k0", "overwrite is fine at the limit");
    expect(s.listSync("w")).toHaveLength(STATE_LIMITS.maxKeys);
  });
  it("secret-shaped strings are redacted before storage (state never holds a key)", () => {
    const s = new InMemoryStateStore();
    s.putSync("w", "k", { note: `token ${FAKE_KEY}`, authorization: "Bearer abc" });
    const out = JSON.stringify(s.getSync("w", "k"));
    expect(out).not.toContain(FAKE_KEY);
    expect(out).toContain("[REDACTED]");
  });
});
