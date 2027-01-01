import { afterEach, beforeEach, expect, it } from "bun:test";
import { processFacts } from "../../../../../../../lib/process-info";
import { quickSleep } from "../../../../../../../lib/__tests__/quick-time";
import { SID, shellSession } from "../../../../../../../lib/__tests__/shell-session";
import { readFileSync } from "node:fs";
import { stopLogPath } from "../../../../../../../lib/session-stop-log";
import { UNCERTAIN, UNCERTAIN_NORMAL } from "../../../../../../../lib/shell-stop";
import { POST } from "../route";

let s: ReturnType<typeof shellSession>;
let realSleep: () => void;
beforeEach(() => { realSleep = quickSleep(); s = shellSession(); s.registry(); });
afterEach(() => { s.end(); realSleep(); });

const COMMAND = "sleep 75";
const background = (id: string, taskId: string) => { s.started(id, COMMAND); s.answered(id, "", { stdout: "", stderr: "", interrupted: false, backgroundTaskId: taskId }); };
/** The stop log, in this test's own HOME. */
const logged = () => readFileSync(stopLogPath(), "utf8").trim().split("\n").map((l) => JSON.parse(l)).map((e) => [e.route, e.shell, e.pid, e.outcome, e.confirmed]);
const ROUTE = "POST /my/api/session/shell/stop";
const ask = async (body: object) => {
  const res = await POST(new Request("http://localhost/my/api/session/shell/stop", { method: "POST", headers: { "cf-connecting-ip": "203.0.113.7", "user-agent": "a browser" }, body: JSON.stringify({ name: SID, ...body }) }));
  return [res.status, await res.json()];
};

it("stops a background command by its tool call; its session goes on", async () => {
  const run = await s.run(COMMAND);
  background("route-a", run.taskId);
  expect(await ask({ id: "route-a", process: `${process.pid}@Sat Dec 26 00:39:30 2026`, name: "the name from before", confirmed: true })).toEqual([200, { success: true }]);
  expect(processFacts(run.proc.pid)).toBeUndefined();
  expect(await ask({ id: "route-a" })).toEqual([409, { success: false, error: "The command has already ended." }]);
  expect(stopLogPath().startsWith(s.root)).toBe(true);
  expect(JSON.parse(readFileSync(stopLogPath(), "utf8").split("\n")[0]!)).toMatchObject({ asked: "the name from before", ip: "203.0.113.7", ua: "a browser" });
  expect(logged()).toEqual([
    [ROUTE, "route-a", process.pid, `stopping pid ${run.proc.pid}`, true],
    [ROUTE, "route-a", process.pid, "stopped", true],
    [ROUTE, "route-a", process.pid, "not stopped: The command has already ended.", false],
  ]);
});

it("stops a normal command too", async () => {
  s.started("route-m", COMMAND);
  const run = await s.run(COMMAND);
  expect(await ask({ id: "route-m", confirmed: true })).toEqual([200, { success: true }]);
  expect(processFacts(run.proc.pid)).toBeUndefined();
  expect(logged().map(([route, shell, , outcome]) => [route, shell, outcome])).toEqual([[ROUTE, "route-m", `stopping pid ${run.proc.pid}`], [ROUTE, "route-m", "stopped"]]);
});

it("refuses everything else and stops nothing", async () => {
  const [normal, twin, lost] = [await s.run(COMMAND), await s.run(COMMAND), await s.run("sleep 76")];
  s.started("route-n", COMMAND);
  background("route-x", "b0missing");
  const answers = [await ask({ id: "route-n" }), await ask({ id: "route-x" }), await ask({ id: "nobody" }), await ask({ id: "route-n", name: "nobody" }), await ask({})];
  expect(answers.map(([status, body]) => [status, body.error])).toEqual([
    [409, UNCERTAIN_NORMAL],
    [409, UNCERTAIN],
    [404, "Command not found."],
    [404, "Session not found."],
    [400, "missing name or id"],
  ]);
  expect(logged().map(([route, shell, , outcome]) => [route, shell, outcome])).toEqual([
    [ROUTE, "route-n", `not stopped: ${UNCERTAIN_NORMAL}`],
    [ROUTE, "route-x", `not stopped: ${UNCERTAIN}`],
    [ROUTE, "nobody", "not stopped: Command not found."],
    [ROUTE, "route-n", "not stopped: Session not found."],
  ]);
  expect([normal, twin, lost].map((r) => processFacts(r.proc.pid) !== undefined)).toEqual([true, true, true]);
});
