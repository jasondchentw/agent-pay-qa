import { registerSecretsFromEnv } from "./redact.js";

/**
 * The ONLY place ANTHROPIC_API_KEY is read (adapter boundary). Returns undefined when absent; callers
 * must never log, store, serialise or pass the value anywhere except the x-api-key header to api.anthropic.com.
 */
export function readApiKey(env: NodeJS.ProcessEnv): string | undefined {
  registerSecretsFromEnv(env);
  const k = env.ANTHROPIC_API_KEY;
  return k ? k : undefined;
}
export function readWorkspaceId(env: NodeJS.ProcessEnv): string | undefined {
  registerSecretsFromEnv(env);
  return env.ANTHROPIC_WORKSPACE_ID || undefined;
}

/** Variables any child process may inherit. Secrets are added only for the LLM adapter process. */
const BASE_ALLOW = ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TZ", "TERM", "TMPDIR", "NODE_OPTIONS", "NODE_PATH", "APQA_SANDBOX", "APQA_EGRESS_SOCKET", "APQA_EGRESS_LOG", "APQA_GUARD_DIR", "APQA_GUARD_STATE"];
const SECRET_FOR_ADAPTER = ["ANTHROPIC_API_KEY", "ANTHROPIC_WORKSPACE_ID"];

/** Scrubbed env for child processes / the sandbox. `forAdapter` keeps the Anthropic secrets (adapter only). */
export function scrubbedEnv(env: NodeJS.ProcessEnv, opts: { forAdapter?: boolean } = {}): NodeJS.ProcessEnv {
  const allow = new Set([...BASE_ALLOW, ...(opts.forAdapter ? SECRET_FOR_ADAPTER : [])]);
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (allow.has(k) && v !== undefined) out[k] = v;
  return out;
}
