import { expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./src/lib/cli-core";

// Scratch repro: prints the CLI result instead of asserting, so keep it out of the suite.
it.skip("repro", async () => {
  const home = mkdtempSync(join(tmpdir(), "use-code-cli-"));
  const dir = join(home, ".claude", "sessions");
  mkdirSync(dir, { recursive: true });
  const proc = Bun.spawn(["sleep", "30"]);
  writeFileSync(join(dir, `${proc.pid}.json`), JSON.stringify({ pid: proc.pid, sessionId: "s", name: "po-turn", cwd: "/w", status: "busy", startedAt: Date.now(), updatedAt: Date.now() }));
  const prev = process.env.HOME;
  process.env.HOME = home;
  let out = "";
  const ow = process.stdout.write;
  const ol = console.log;
  process.stdout.write = ((c: any) => { out += String(c); return true; }) as any;
  console.log = (...a: any[]) => { out += a.map(String).join(" "); };
  try {
    const code = await runCli(["session", "po-turn", "--pause", "--turn", "--json"]);
    console.error("code", code, "OUT:", JSON.stringify(out));
  } finally {
    process.stdout.write = ow;
    console.log = ol;
    process.env.HOME = prev;
    proc.kill("SIGKILL");
  }
  expect(1).toBe(1);
});
