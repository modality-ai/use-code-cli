import { describe, expect, it } from "bun:test";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createEnvGuard, diffEnv, formatLeaks, restoreEnv, snapshotEnv } from "../test-env-guard";

describe("S6 env guard: diff / restore", () => {
  it("sees added, changed and deleted keys, and ignores the unwatched ones", () => {
    const env: NodeJS.ProcessEnv = { HOME: "/h", KEEP: "1", GONE: "x", NODE_ENV: "dev" };
    const snap = snapshotEnv(env);
    env.HOME = "/leak";
    env.ADDED = "a";
    delete env.GONE;
    env.NODE_ENV = "test";
    env.TUNNEL_HOST_NAME = "t";
    expect(diffEnv(snap, env)).toEqual([
      { key: "ADDED", before: undefined, after: "a" },
      { key: "GONE", before: "x", after: undefined },
      { key: "HOME", before: "/h", after: "/leak" },
    ]);
    restoreEnv(snap, env);
    expect(env).toEqual({ HOME: "/h", KEEP: "1", GONE: "x", NODE_ENV: "test", TUNNEL_HOST_NAME: "t" });
    expect(diffEnv(snap, env)).toEqual([]);
  });

  it("blames the file that left the change, restores it before the next file, and checks the last file at finish", () => {
    const env: NodeJS.ProcessEnv = { HOME: "/preload" };
    const guard = createEnvGuard(env);
    expect(guard.enter("/r/a.test.ts")).toBeNull();
    env.HOME = "/tmp/ps-1";
    const leak = guard.enter("/r/b.test.ts");
    expect(leak).toEqual({ file: "/r/a.test.ts", changes: [{ key: "HOME", before: "/preload", after: "/tmp/ps-1" }] });
    expect(env.HOME).toBe("/preload");
    // A file that restores what it set is clean.
    env.X = "1";
    delete env.X;
    expect(guard.enter("/r/c.test.ts")).toBeNull();
    // The same file again (a second resolve) is not a boundary.
    env.Y = "1";
    expect(guard.enter("/r/c.test.ts")).toBeNull();
    expect(guard.finish()).toEqual({ file: "/r/c.test.ts", changes: [{ key: "Y", before: undefined, after: "1" }] });
    expect(env.Y).toBeUndefined();
    expect(guard.leaks.map((l) => l.file)).toEqual(["/r/a.test.ts", "/r/c.test.ts"]);
    expect(formatLeaks(guard.leaks, "/r")).toContain("\n  a.test.ts\n    HOME: \"/preload\" -> \"/tmp/ps-1\"");
  });
});

describe("S6 env guard: a real bun test run with the preload", () => {
  it("fails the run naming the leaking file (also a top-level write), and the files after it see the clean env", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "env-guard-run-")));
    writeFileSync(join(dir, "a-leaks.test.ts"), `import { test } from "bun:test";\ntest("a", () => { process.env.HOME = "/tmp/leaked-home"; });\n`);
    writeFileSync(join(dir, "b-top.test.ts"), `import { test } from "bun:test";\nprocess.env.GUARD_TOP = "b";\ntest("b", () => {});\n`);
    writeFileSync(join(dir, "c-sees.test.ts"), `import { expect, test } from "bun:test";\ntest("c", () => { expect(process.env.HOME).not.toBe("/tmp/leaked-home"); expect(process.env.GUARD_TOP).toBeUndefined(); });\n`);
    const preload = resolve(import.meta.dir, "../test-preload.ts");
    const proc = Bun.spawn(
      [process.execPath, "test", "--preload", preload, "./a-leaks.test.ts", "./b-top.test.ts", "./c-sees.test.ts"],
      // This run's HOME is already the preload's temp home; the child makes its own under it.
      { cwd: dir, env: { ...process.env, NODE_ENV: "test" }, stdout: "pipe", stderr: "pipe" },
    );
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const all = out + err;
    expect(code).toBe(1);
    expect(all).toContain("process.env leaked out of 2 test file(s)");
    expect(all).toMatch(/\n {2}a-leaks\.test\.ts\n {4}HOME: "[^"]+" -> "\/tmp\/leaked-home"/);
    expect(all).toMatch(/\n {2}b-top\.test\.ts\n {4}GUARD_TOP: \(unset\) -> "b"/);
    expect(all).not.toMatch(/\(fail\) c\b/);
    expect(all).toContain("3 pass");
  }, 30_000);
});
