import { afterEach, beforeEach, expect, it } from "bun:test";
import { join } from "node:path";
import { childPids, ownPids, processArgs, processFacts } from "../process-info";
import { shellSession } from "./shell-session";
import { until } from "./until";

let s: ReturnType<typeof shellSession>;
beforeEach(() => { s = shellSession(); });
afterEach(() => s.end());

/** Times of this run only, so that nothing else is meant. */
const time = (n: number) => `${n}.${process.pid}`;
const sleeps = () => ownPids().filter((pid) => processArgs(pid)?.[1]?.endsWith(`.${process.pid}`)).length;

it("a test's end ends all that its shells started, also when a shell is gone already", async () => {
  const lost = await s.run(`sleep ${time(61)} >/dev/null & sleep ${time(62)}`);
  await s.run(`(trap "" TERM; sleep ${time(63)}; true)`);
  await s.run(`sleep ${time(64)}`, { detached: false });
  await until(() => expect(sleeps()).toBe(4));
  lost.proc.kill("SIGKILL");
  await lost.proc.exited;
  expect(sleeps()).toBe(4);
  s.end();
  await until(() => expect(sleeps()).toBe(0));
});

it("a run that is cut short leaves none behind", async () => {
  const code = `const { shellSession } = await import(${JSON.stringify(join(import.meta.dir, "shell-session.ts"))});
    const s = shellSession(); const run = await s.run('trap "" TERM; while true; do sleep ${time(65)}; done'); console.log(run.proc.pid); setInterval(() => {}, 1000);`;
  const other = Bun.spawn([process.execPath, "-e", code], { stdout: "pipe", stderr: "inherit" });
  const { value } = await other.stdout.getReader().read();
  const shell = Number(new TextDecoder().decode(value));
  await until(() => expect(childPids(shell).length).toBe(1));
  other.kill("SIGKILL");
  await until(() => expect([processFacts(shell), sleeps()]).toEqual([undefined, 0]), 5_000);
});
