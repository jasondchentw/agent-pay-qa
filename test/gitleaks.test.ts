import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// gitleaks config + hook. Runs the real (pinned) gitleaks binary when installed; otherwise those cases are skipped.
// Synthetic random values only, generated at runtime and never printed; all output is --redact.
const ROOT = resolve(__dirname, "..");
const which = () => {
  const p = spawnSync("bash", ["-lc", "command -v gitleaks"], { encoding: "utf8" }).stdout.trim();
  if (p) return p;
  const local = join(homedir(), ".local/bin/gitleaks");
  return existsSync(local) ? local : "";
};
const GL = which();
const rnd = (n: number) => randomBytes(n).toString("base64").replace(/[^A-Za-z0-9]/g, "").padEnd(n, "x").slice(0, n);
const hex = (n: number) => randomBytes(n).toString("hex");
const uuid = () => `${hex(4)}-${hex(2)}-${hex(2)}-${hex(2)}-${hex(6)}`;

function scanDir(files: Record<string, string>): { rule: string; file: string }[] {
  const d = mkdtempSync(join(tmpdir(), "apqa-gl-"));
  const rep = join(d, "..", `${d.split("/").pop()}.json`);
  try {
    for (const [k, v] of Object.entries(files)) writeFileSync(join(d, k), v);
    spawnSync(GL, ["dir", "--config", join(ROOT, ".gitleaks.toml"), "--redact", "--no-banner", "-f", "json", "-r", rep, d], { encoding: "utf8" });
    return (JSON.parse(readFileSync(rep, "utf8")) as { RuleID: string; File: string }[]).map((f) => ({ rule: f.RuleID, file: f.File.split("/").pop()! }));
  } finally {
    rmSync(d, { recursive: true, force: true });
    rmSync(rep, { force: true });
  }
}

describe("gitleaks config and pin (static)", () => {
  it("extends the default ruleset and defines the project rules", () => {
    const t = readFileSync(join(ROOT, ".gitleaks.toml"), "utf8");
    expect(t).toMatch(/\[extend\]\s*\nuseDefault = true/);
    for (const id of ["apqa-anthropic-key", "apqa-anthropic-workspace-id", "apqa-anthropic-workspace-env", "apqa-cdp-api-key-name", "apqa-cdp-secret-env", "apqa-evm-private-key", "apqa-wallet-mnemonic", "apqa-bare-hex64"]) expect(t).toContain(`id = "${id}"`);
  });
  it(".gitleaksignore only contains exact fingerprints (no patterns)", () => {
    const lines = readFileSync(join(ROOT, ".gitleaksignore"), "utf8").split("\n").filter((l) => l && !l.startsWith("#"));
    for (const l of lines) expect(l).toMatch(/^(?:[0-9a-f]{40}:)?[\w./-]+:[\w-]+:\d+$/);
  });
  it("version + sha256 are pinned and used by CI", () => {
    const env = readFileSync(join(ROOT, "scripts/gitleaks-version.env"), "utf8");
    expect(env).toMatch(/^GITLEAKS_VERSION=\d+\.\d+\.\d+$/m);
    expect(env).toMatch(/^GITLEAKS_SHA256_LINUX_X64=[0-9a-f]{64}$/m);
    const ci = readFileSync(join(ROOT, ".github/workflows/offline-ci.yml"), "utf8");
    expect(ci).toContain("fetch-depth: 0");
    expect(ci).toContain("--redact");
    expect(ci).toContain("sha256sum -c");
    expect(ci).not.toMatch(/\$\{\{\s*secrets\./);
  });
});

describe.skipIf(!GL)("gitleaks rules (real binary)", () => {
  it("flags synthetic Anthropic / workspace / CDP / private key / mnemonic values", () => {
    const words = "abandon ability able about above absent absorb abstract absurd abuse access accident".split(" ");
    const hits = scanDir({
      "a.txt": `key = sk-ant-api03-${rnd(60)}\n`,
      "b.txt": `id: wrkspc_${rnd(24)}\n`,
      "c.env": `ANTHROPIC_WORKSPACE_ID=${rnd(20)}\n`,
      "d.txt": `organizations/${uuid()}/apiKeys/${uuid()}\n`,
      "e.env": `CDP_API_KEY_SECRET=${rnd(40)}\n`,
      "f.ts": `const PRIVATE_KEY = "0x${hex(32)}";\n`,
      "g.ts": `mnemonic: "${words.sort(() => Math.random() - 0.5).join(" ")}"\n`,
    });
    // a file can match several rules (e.g. PRIVATE_KEY=0x… also matches apqa-bare-hex64); report order is not stable
    const rules = (f: string) => hits.filter((h) => h.file === f).map((h) => h.rule);
    const by = { get: (f: string) => { const r = rules(f); return r.find((x) => x !== "apqa-bare-hex64") ?? r[0]; } };
    expect(by.get("a.txt")).toMatch(/anthropic/);
    expect(by.get("b.txt")).toBe("apqa-anthropic-workspace-id");
    expect(by.get("c.env")).toBe("apqa-anthropic-workspace-env");
    expect(by.get("d.txt")).toBe("apqa-cdp-api-key-name");
    expect(by.get("e.env")).toBe("apqa-cdp-secret-env");
    expect(by.get("f.ts")).toBe("apqa-evm-private-key");
    expect(rules("f.ts")).toContain("apqa-bare-hex64");
    expect(by.get("g.ts")).toBe("apqa-wallet-mnemonic");
  });
  it("apqa-bare-hex64: flags a bare 0x + exactly 64 hex (key/nonce/tx-hash shaped); not 63 or 65", () => {
    const hits = scanDir({ "h.ts": `nonce: "0x${hex(32)}"\n`, "s.ts": `x = 0x${hex(32).slice(1)}\n`, "l.ts": `y = 0x${hex(32)}a\n` });
    expect(hits).toEqual([{ rule: "apqa-bare-hex64", file: "h.ts" }]);
  });
  it("does not flag placeholders or the public Hardhat test mnemonic", () => {
    expect(scanDir({
      "p.md": `ANTHROPIC_API_KEY=${["sk", "ant", "REDACTED"].join("-")}-placeholder-value\nmnemonic: "test test test test test test test test test test test junk"\n`,
    })).toEqual([]);
  });
  it("pre-commit gitleaks step blocks a staged synthetic key (redacted output) and passes a clean commit", () => {
    const d = mkdtempSync(join(tmpdir(), "apqa-glrepo-"));
    try {
      const g = (...a: string[]) => execFileSync("git", ["-C", d, ...a], { encoding: "utf8" });
      g("init", "-q"); mkdirSync(join(d, "scripts/hooks"), { recursive: true });
      copyFileSync(join(ROOT, ".gitleaks.toml"), join(d, ".gitleaks.toml"));
      copyFileSync(join(ROOT, "scripts/hooks/gitleaks-staged.sh"), join(d, "scripts/hooks/gitleaks-staged.sh"));
      const run = () => spawnSync("bash", [join(d, "scripts/hooks/gitleaks-staged.sh")], { cwd: d, encoding: "utf8", env: { ...process.env, PATH: `${GL.replace(/\/gitleaks$/, "")}:${process.env.PATH}` } });
      writeFileSync(join(d, "ok.txt"), "hello\n"); g("add", "ok.txt");
      expect(run().status).toBe(0);
      const secret = `sk-ant-api03-${rnd(60)}`;
      writeFileSync(join(d, "leak.ts"), `export const k = "${secret}";\n`); g("add", "leak.ts");
      const r = run();
      expect(r.status).not.toBe(0);
      expect(r.stdout + r.stderr).not.toContain(secret);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("pre-commit degrades gracefully without gitleaks", () => {
  it("prints a clear message and exits 0 (or 1 with APQA_REQUIRE_GITLEAKS=1)", () => {
    const env = { PATH: "/usr/bin:/bin", HOME: "/nonexistent-home" };
    const r = spawnSync("bash", [join(ROOT, "scripts/hooks/gitleaks-staged.sh")], { cwd: ROOT, encoding: "utf8", env });
    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(/gitleaks: not installed .*SKIPPING/);
    expect(r.stderr).toContain("scripts/install-gitleaks.sh");
    expect(spawnSync("bash", [join(ROOT, "scripts/hooks/gitleaks-staged.sh")], { cwd: ROOT, encoding: "utf8", env: { ...env, APQA_REQUIRE_GITLEAKS: "1" } }).status).toBe(1);
  });
});
