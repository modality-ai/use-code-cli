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
// Keep CLAUDE_CONFIG_DIR from leaking the real config into tests unless a test
// sets it explicitly. Do not force-set it here; individual tests that need a
// claude dir create it under HOME.
mkdirSync(join(testHome, ".use-code-cli"), { recursive: true });
mkdirSync(join(testHome, ".claude"), { recursive: true });
