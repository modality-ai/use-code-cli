import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { bunMockModule } from "modality-bun-kit";

const sessions = [
  { pid: 11, sessionId: "sid-asks", name: "asks", online: true, cwd: "/tmp/a", status: "idle", updatedAt: 10 },
  { pid: 12, sessionId: "sid-off", name: "off", online: false, cwd: "/tmp/b", status: "idle", updatedAt: 5 },
];
const calls: any[] = [];
let asksUser: string | null = null;

const resetSessions = await bunMockModule("../../../../../../lib/sessions", () => ({
  readSessions: async () => sessions,
  findSessionsFuzzy: (all: any[], target: string) => all.filter((s) => s.name === target || s.sessionId === target),
}), import.meta.dir);
const resetScripts = await bunMockModule("../../../../../../scripts/index", () => ({
  aiTool: {
    execute: async (props: any) => {
      calls.push(props);
      return { success: true, data: { asksUser } };
    },
  },
}), import.meta.dir);
const { POST } = await import("../route");
afterAll(() => {
  resetScripts();
  resetSessions();
});

const post = (body: unknown) =>
  POST(new Request("http://localhost/my/api/session/un-needs-you", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
const dismissals = () => calls.filter((c) => c["un-needs-you"]);

describe("POST /my/api/session/un-needs-you", () => {
  beforeEach(() => {
    calls.length = 0;
    asksUser = "Ship it now?";
  });

  it("dismisses the question the page showed, by the resolved pid", async () => {
    expect((await post({ name: "sid-asks", question: "Ship it now?" })).status).toBe(200);
    expect(dismissals()).toEqual([{ command: "session", target: "11", json: true, "un-needs-you": true }]);
  });

  it("dismisses nothing when the session has asked something newer", async () => {
    asksUser = "Delete the old table?";
    expect((await post({ name: "sid-asks", question: "Ship it now?" })).status).toBe(409);
    expect(dismissals()).toEqual([]);
  });

  it("refuses a missing, unknown or offline target", async () => {
    expect((await post({ name: "sid-asks" })).status).toBe(400);
    expect((await post({ name: "nobody", question: "x?" })).status).toBe(404);
    expect((await post({ name: "off", question: "x?" })).status).toBe(409);
    expect(calls).toEqual([]);
  });
});
