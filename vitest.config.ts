import { defineConfig } from "vitest/config";
export default defineConfig({ test: { include: ["test/**/*.test.ts"], setupFiles: ["test/setup-hooks.ts"], globalSetup: ["test/global-ledger-guard.ts"] } });
