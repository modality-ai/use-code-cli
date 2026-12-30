import { describe, expect, it } from "bun:test";
import { loadTerminalOwner, ownerOf } from "../terminal-owner";
import { loadData } from "../[jobId]/page";
import { named } from "../../../../lib/__tests__/named-cases";

const LIST = [
  { name: "po-use-code-cli", sessionId: "4be7d7a1", ptyJobId: "pty-1-93143" },
  { name: "use-code-cli-1225-1639", sessionId: "13d69a34", ptyJobId: "pty-1-16954" },
  { name: "outside", sessionId: "99", ptyJobId: null },
];

describe("ownerOf", () => {
  it("the session of the job, or null", async () => {
    await named("a job with a matching session → its name and sessionId", async () => {
      expect(ownerOf(LIST, "pty-1-16954")).toEqual({ name: "use-code-cli-1225-1639", sessionId: "13d69a34" });
    });
    await named("no matching session (a scratch job) → null", async () => {
      expect(ownerOf(LIST, "pty-1-47160")).toBeNull();
    });
    await named("empty job id, a missing list, or a match without a sessionId → null; a nameless match uses its id", async () => {
      expect(ownerOf(LIST, "")).toBeNull();
      expect(ownerOf(null, "pty-1-93143")).toBeNull();
      expect(ownerOf([{ ptyJobId: "pty-1-1" }], "pty-1-1")).toBeNull();
      expect(ownerOf([{ sessionId: "abc", ptyJobId: "pty-1-1" }], "pty-1-1")).toEqual({ name: "abc", sessionId: "abc" });
    });
  });
});

describe("loadTerminalOwner", () => {
  it("at most one listing per call, and null instead of a throw", async () => {
    await named("one listing per call; the error path is null, never a throw", async () => {
      let calls = 0;
      expect(await loadTerminalOwner("pty-1-93143", async () => (calls++, LIST))).toEqual({ name: "po-use-code-cli", sessionId: "4be7d7a1" });
      expect(calls).toBe(1);
      expect(await loadTerminalOwner("pty-1-93143", async () => { throw new Error("sessions failed"); })).toBeNull();
    });
    await named("no job id → null without listing", async () => {
      let calls = 0;
      expect(await loadTerminalOwner("", async () => (calls++, LIST))).toBeNull();
      expect(calls).toBe(0);
    });
  });
});

describe("terminal page loadData", () => {
  it("passes the owner through, and still loads when the lookup fails", async () => {
    const found = await loadData({ params: { jobId: "pty-1-16954" } }, { isJobId: async () => true, loadOwner: (id) => loadTerminalOwner(id, async () => LIST) });
    expect(found).toMatchObject({ jobId: "pty-1-16954", owner: { name: "use-code-cli-1225-1639", sessionId: "13d69a34" } });
    const failed = await loadData({ params: { jobId: "pty-1-16954" } }, { isJobId: async () => true, loadOwner: (id) => loadTerminalOwner(id, async () => { throw new Error("x"); }) });
    expect(failed).toMatchObject({ jobId: "pty-1-16954", owner: null });
  });
});
