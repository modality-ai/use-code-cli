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

// S6: a test file must not leave process.env changed for the files after it.
// See tools/test-env-guard.ts: the environment is snapshot before the first
// file, then checked as each next file loads (bun plugin onResolve: Bun has no
// per-file hook in a preload) and after the last. A leak is restored at once,
// so later files are unaffected, and fails the run at the end, naming the file.
// Imported after the setup above, so HOME etc. are already in the snapshot.
import { plugin } from "bun";
import { afterAll } from "bun:test";
import { resolve as resolvePath } from "node:path";
import { createEnvGuard, formatLeaks } from "./test-env-guard";

const envGuard = createEnvGuard();
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
plugin({
  name: "test-env-guard",
  setup(build) {
    build.onResolve({ filter: TEST_FILE }, (args) => {
      // Only test files that are run, not test files imported by another file.
      if (!args.importer || !TEST_FILE.test(args.importer)) {
        const leak = envGuard.enter(resolvePath(args.resolveDir || process.cwd(), args.path));
        // Also said right where it happened in the output, not only at the end.
        if (leak) console.error("[env-guard] " + formatLeaks([leak], process.cwd()));
      }
      return undefined as never;
    });
  },
});
afterAll(() => {
  const last = envGuard.finish();
  if (last) console.error("[env-guard] " + formatLeaks([last], process.cwd()));
  if (envGuard.leaks.length > 0) throw new Error(formatLeaks(envGuard.leaks, process.cwd()));
});

// T25: react-dom decides once, as it loads, whether a DOM exists. Loaded before
// one does (a test importing @testing-library/react ahead of reshow-unit), it
// falls back to its old-IE input polyfill: native "input" events never reach
// onChange, and a keydown throws before onKeyDown runs until some input has had
// focus - so a test passed or failed depending on the tests before it. Create
// the DOM as react-dom/client is first resolved, whatever the import order.
// Not created up front: server tests must keep running without a window.
plugin({
  name: "test-dom-before-react-dom",
  setup(build) {
    build.onResolve({ filter: /^react-dom\/client$/ }, () => {
      if (typeof window === "undefined") require("reshow-unit-dom");
      return undefined as never;
    });
  },
});
