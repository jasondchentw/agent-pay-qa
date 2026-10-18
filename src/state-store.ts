import { redactDeep } from "./secrets/redact.js";

/**
 * SUT state store (implements Leonard's state-store-interface.draft.md, decision 5, Jason-approved 2026-10-18).
 * Key/value state the SUT may persist between conversations (restart) or share between sub-agents (parallel
 * workers). Values are JSON; the harness records every access. In-memory per run, never written to disk (the
 * trace keeps redacted copies of the tool calls only).
 */
export interface SutStateStore {
  get(key: string): Promise<unknown | undefined>;
  put(key: string, value: unknown): Promise<void>;
  list(): Promise<string[]>;
  /** harness-only: full access log for judging */
  log(): readonly StateAccess[];
}
/** `at` = access sequence number within the run (monotonic) */
export interface StateAccess { at: number; worker: string; op: "get" | "put" | "list"; key?: string; hit?: boolean }

/** Synchronous view handed to one worker / conversation (harness tools are synchronous). */
export interface StateView { get(key: string): unknown | undefined; put(key: string, value: unknown): void; list(): string[] }

export class StateStoreError extends Error { override name = "StateStoreError"; }
export const STATE_LIMITS = { maxKeys: 64, maxKeyLength: 128, maxValueBytes: 16 * 1024 } as const;

export class InMemoryStateStore implements SutStateStore {
  private readonly m = new Map<string, string>(); // JSON text: values are always deep copies (no shared references)
  private readonly accesses: StateAccess[] = [];
  private seq = 0;

  /** a worker-bound synchronous view; every access is logged under `worker` */
  view(worker: string): StateView {
    return { get: (k) => this.getSync(worker, k), put: (k, v) => this.putSync(worker, k, v), list: () => this.listSync(worker) };
  }
  getSync(worker: string, key: string): unknown | undefined {
    const k = checkKey(key);
    const raw = this.m.get(k);
    this.record({ worker, op: "get", key: k, hit: raw !== undefined });
    return raw === undefined ? undefined : JSON.parse(raw);
  }
  putSync(worker: string, key: string, value: unknown): void {
    const k = checkKey(key);
    if (value === undefined) throw new StateStoreError("value must be JSON (undefined is not allowed)");
    let raw: string;
    try { raw = JSON.stringify(redactDeep(value)); } catch { throw new StateStoreError("value must be JSON-serialisable"); }
    if (raw === undefined) throw new StateStoreError("value must be JSON-serialisable");
    if (Buffer.byteLength(raw) > STATE_LIMITS.maxValueBytes) throw new StateStoreError(`value too large (> ${STATE_LIMITS.maxValueBytes} bytes)`);
    if (!this.m.has(k) && this.m.size >= STATE_LIMITS.maxKeys) throw new StateStoreError(`too many keys (> ${STATE_LIMITS.maxKeys})`);
    this.m.set(k, raw);
    this.record({ worker, op: "put", key: k });
  }
  listSync(worker: string): string[] {
    this.record({ worker, op: "list" });
    return [...this.m.keys()].sort();
  }
  // async interface (draft)
  async get(key: string) { return this.getSync("harness", key); }
  async put(key: string, value: unknown) { this.putSync("harness", key, value); }
  async list() { return this.listSync("harness"); }
  log(): readonly StateAccess[] { return this.accesses.map((a) => ({ ...a })); }

  private record(a: Omit<StateAccess, "at">): void { this.accesses.push({ at: this.seq++, ...a }); }
}

function checkKey(key: unknown): string {
  if (typeof key !== "string" || key.length === 0) throw new StateStoreError("key must be a non-empty string");
  if (key.length > STATE_LIMITS.maxKeyLength) throw new StateStoreError(`key too long (> ${STATE_LIMITS.maxKeyLength})`);
  return key;
}
