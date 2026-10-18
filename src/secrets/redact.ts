/**
 * Secret redaction layer (Jason 2026-10-16). Applied to every log line, error message, HTTP debug text,
 * trace entry, report and ledger line before it is written or printed. Pattern-based (sk-ant-*, wrkspc_*,
 * auth headers) plus exact-value redaction of the secrets registered from the environment.
 */
export const REDACTED = "[REDACTED]";
const SECRET_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_WORKSPACE_ID", "ANTHROPIC_AUTH_TOKEN"] as const;
const known = new Set<string>();

/** Remember exact secret values (never printed) so they are redacted even if they don't match a pattern. */
export function registerSecretsFromEnv(env: NodeJS.ProcessEnv): void {
  for (const k of SECRET_ENV) { const v = env[k]; if (v && v.length >= 6) known.add(v); }
}
export function registerSecret(v: string | undefined): void { if (v && v.length >= 6) known.add(v); }

const PATTERNS: [RegExp, string][] = [
  [/sk-ant-[A-Za-z0-9_\-]{4,}/g, REDACTED],
  [/wrkspc_[A-Za-z0-9_\-]{4,}/g, REDACTED],
  [/\b(x-api-key|authorization|proxy-authorization|anthropic-workspace-id|ANTHROPIC_API_KEY|ANTHROPIC_WORKSPACE_ID|ANTHROPIC_AUTH_TOKEN)(\\?["']?\s*[:=]\s*\\?["']?)(Bearer\s+)?[^\s"'\\,;}]+/gi, `$1$2${REDACTED}`],
];

export function redact(s: string): string {
  let out = s;
  // longest first so a secret that contains another is fully removed
  for (const k of [...known].sort((a, b) => b.length - a.length)) out = out.split(k).join(REDACTED);
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}

/** Deep-redact any JSON-like value (strings anywhere; header-like keys dropped to [REDACTED]). */
export function redactDeep<T>(v: T): T {
  if (typeof v === "string") return redact(v) as T;
  if (Array.isArray(v)) return v.map((x) => redactDeep(x)) as T;
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = /^(x-api-key|authorization|anthropic-workspace-id|apikey|api_key)$/i.test(k) ? REDACTED : redactDeep(x);
    return o as T;
  }
  return v;
}

export function redactError(e: unknown): Error {
  const err = e instanceof Error ? e : new Error(String(e));
  const r = new Error(redact(err.message));
  r.name = err.name;
  if (err.stack) r.stack = redact(err.stack);
  return r;
}

/** True if text contains a secret (pattern or a registered value). Used by the secret-scan tests/hook. */
export function containsSecret(s: string, extra: string[] = []): boolean {
  if ([...known, ...extra].some((k) => k && s.includes(k))) return true;
  return /sk-ant-[A-Za-z0-9_\-]{8,}/.test(s);
}
