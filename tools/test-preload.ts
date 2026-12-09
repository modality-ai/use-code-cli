import { beforeEach } from "bun:test";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate every test file from the real user home. All use-code-cli state paths
// are resolved per-call from process.env.HOME (see src/lib/state-paths.ts and
// the per-module stateDir() helpers), so overriding HOME routes ~/.use-code-cli,
// ~/.claude, etc. into a throwaway temp dir. Tests that need a specific HOME
// still set process.env.HOME themselves (and restore it) - this just ensures the
// default is never the real home.
const testHome = mkdtempSync(join(tmpdir(), "use-code-cli-test-home-"));
process.env.HOME = testHome;
// A real .env hostname must not switch every test into named-tunnel mode;
// tests that need it set it explicitly. Also clear it before EVERY test: Bun
// can (re)load .env after this preload runs, so a one-time delete is not enough.
delete process.env.TUNNEL_HOST_NAME;
delete process.env.TUNNEL_TRANSPORT_PROTOCOL;
beforeEach(() => {
  delete process.env.TUNNEL_HOST_NAME;
  delete process.env.TUNNEL_TRANSPORT_PROTOCOL;
});
// Keep CLAUDE_CONFIG_DIR from leaking the real config into tests unless a test
// sets it explicitly. Do not force-set it here; individual tests that need a
// claude dir create it under HOME.
mkdirSync(join(testHome, ".use-code-cli"), { recursive: true });
// Uploads default to the literal /tmp/.use-code-cli/uploads (not under HOME),
// so route them into the temp home too; tests needing their own dir set it.
process.env.USE_CODE_CLI_UPLOADS_DIR = join(testHome, ".use-code-cli", "uploads");
mkdirSync(join(testHome, ".claude"), { recursive: true });
