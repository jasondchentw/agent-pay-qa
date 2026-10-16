#!/usr/bin/env node
// Local secret scan (Jason 2026-10-16). Usage: node scripts/secret-scan.mjs [--staged] [paths...]
// Flags sk-ant-* keys, wrkspc_* ids, and the exact values of ANTHROPIC_API_KEY / ANTHROPIC_WORKSPACE_ID
// if set in the env. Prints only file:line and the rule name, never the matched value.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
const SKIP = new Set(["node_modules", ".git", "dist"]);
const rules = [["anthropic-key", /sk-ant-[A-Za-z0-9_\-]{8,}/], ["workspace-id", /wrkspc_[A-Za-z0-9_\-]{8,}/]];
for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_WORKSPACE_ID"]) { const v = process.env[k]; if (v && v.length >= 6) rules.push([`env:${k}`, v]); }
const walk = (p, out) => { if (!existsSync(p)) return out; const st = statSync(p); if (st.isDirectory()) { for (const n of readdirSync(p)) if (!SKIP.has(n)) walk(join(p, n), out); } else if (st.size < 5_000_000) out.push(p); return out; };
const argv = process.argv.slice(2);
let files;
if (argv[0] === "--staged") files = execFileSync("git", ["diff", "--cached", "--name-only", "--diff-filter=ACMR"], { encoding: "utf8" }).split("\n").filter(Boolean);
else files = (argv.length ? argv : ["."]).flatMap((p) => walk(p, []));
const hits = [];
for (const f of files) {
  let text;
  try { text = argv[0] === "--staged" ? execFileSync("git", ["show", `:${f}`], { encoding: "utf8", maxBuffer: 1 << 26 }) : readFileSync(f, "utf8"); } catch { continue; }
  text.split("\n").forEach((line, i) => { for (const [name, r] of rules) if (typeof r === "string" ? line.includes(r) : r.test(line)) hits.push(`${f}:${i + 1}: ${name}`); });
}
if (hits.length) { process.stderr.write(`secret-scan: ${hits.length} possible secret(s) found (values not shown):\n${hits.join("\n")}\n`); process.exit(1); }
process.stdout.write(`secret-scan: clean (${files.length} files)\n`);
