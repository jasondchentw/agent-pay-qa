import type { AgentAdapter, AgentTask, AgentTools, AgentUsage, RunContext } from "./types.js";

/**
 * Real LLM adapter — STUB ONLY in milestone 1. Makes no network calls and reads no keys.
 * Future implementation must: report token usage per run (F-08), enforce a cost cap against the
 * NT$10,000 90-day budget, and vary seed/temperature/phrasing across N runs.
 */
export interface LlmAdapterOptions {
  provider: string;
  model: string;
  temperature?: number;
  maxCostTwdPerRun: number;
}

export class LlmAdapterNotImplemented extends Error {}

export class LlmAdapter implements AgentAdapter {
  readonly name: string;
  constructor(public readonly opts: LlmAdapterOptions) { this.name = `llm:${opts.provider}/${opts.model}`; }
  async run(_t: AgentTask, _tools: AgentTools, _ctx: RunContext): Promise<{ usage: AgentUsage }> {
    throw new LlmAdapterNotImplemented("LLM adapter is not implemented yet (milestone 1 stub; no API calls).");
  }
}
