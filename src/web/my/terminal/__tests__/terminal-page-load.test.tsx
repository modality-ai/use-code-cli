import { describe, expect, it } from "bun:test";
import React from "react";
import { renderToString } from "react-dom/server";
import { loadData } from "../[jobId]/page";
import TerminalApp from "../[jobId]/TerminalApp.client";
import { terminalNoticeText } from "../terminal-breadcrumb";
import { findPtyLaunchForSession } from "../../../../lib/session-pty-id";
import type { SessionInfo } from "../../../../lib/sessions";
import { named } from "../../../../lib/__tests__/named-cases";

const session = (over: Partial<SessionInfo>) =>
  ({ cwd: "/tmp", startedAt: 1, online: true, ...over }) as SessionInfo;

const SESSIONS = [
  session({ pid: 111, sessionId: "13d69a34-1603-44e8-a588-6317a7333b89", name: "use-code-cli-1225-1639" }),
  session({ pid: 222, sessionId: "202561b6-1458-48b8-9952-fb1a296fe795", name: "plain-shell" }),
  session({ pid: 333, sessionId: "aaaa1111-0000-0000-0000-000000000001", name: "twin" }),
  session({ pid: 444, sessionId: "bbbb2222-0000-0000-0000-000000000002", name: "twin" }),
];

/** The real resolver over fixed sessions; only pid 111 runs in a pty job. */
const resolve = (target: string) =>
  findPtyLaunchForSession(target, {
    readSessions: async () => SESSIONS,
    resolveOffline: async () => undefined,
    findPtyLaunch: async (pid) => (pid === 111 ? { pid: 100, jobId: "pty-1-16954" } : undefined),
  });

const load = (target: string, isJob = false) =>
  loadData(
    { params: { jobId: target }, request: new Request(`http://localhost:3000/my/terminal/${target}?m=1`) },
    { isJobId: async () => isJob, loadOwner: async () => null, findPtyLaunchForSession: resolve },
  );

describe("terminal loadData: the URL names a job or a session", () => {
  it("a job id, a sessionId and a session name all lead to the job", async () => {
    await named("keeps a pty job id as it is", async () => {
      expect(await load("pty-1-16954", true)).toEqual({ jobId: "pty-1-16954", owner: null, location: "/my/terminal/pty-1-16954?m=1" });
    });
    await named("maps a sessionId to the job it runs in, keeping the URL as the way-back key", async () => {
      expect(await load("13d69a34-1603-44e8-a588-6317a7333b89")).toEqual({
        jobId: "pty-1-16954",
        owner: { name: "use-code-cli-1225-1639", sessionId: "13d69a34-1603-44e8-a588-6317a7333b89" },
        location: "/my/terminal/13d69a34-1603-44e8-a588-6317a7333b89?m=1",
      });
    });
    await named("maps a session name to the same job", async () => {
      expect((await load("use-code-cli-1225-1639")).jobId).toBe("pty-1-16954");
    });
  });

  it("a target without a job gets a notice that says why", async () => {
    await named("an online session outside any pty job gets the not-in-a-web-terminal notice and no job", async () => {
      const data = await load("202561b6-1458-48b8-9952-fb1a296fe795");
      expect(data.jobId).toBe("");
      expect(data.owner).toEqual({ name: "plain-shell", sessionId: "202561b6-1458-48b8-9952-fb1a296fe795" });
      expect(data.notice).toEqual({ kind: "no-pty", name: "plain-shell", sessionId: "202561b6-1458-48b8-9952-fb1a296fe795", online: true });
      expect(terminalNoticeText(data.notice!)).toBe(
        "plain-shell isn't running in a web terminal. It was started in a normal terminal, so it can't be opened here.",
      );
    });
    await named("an unknown target shows the resolver's error", async () => {
      const data = await load("nobody");
      expect(data).toMatchObject({ jobId: "", owner: null, notice: { kind: "error" } });
      expect(terminalNoticeText(data.notice!)).toContain('No session matches "nobody"');
    });
    await named("an ambiguous name shows the resolver's error", async () => {
      const data = await load("twin");
      expect(data.jobId).toBe("");
      expect(data.notice?.kind).toBe("error");
      expect(terminalNoticeText(data.notice!)).toBe((await resolve("twin") as { error: string }).error);
    });
    await named("an offline session is told apart from one in a normal terminal", async () => {
      expect(terminalNoticeText({ kind: "no-pty", name: "old", sessionId: "x", online: false })).toBe("old isn't running, so it has no web terminal.");
    });
  });
});

describe("TerminalApp with a notice", () => {
  it("shows the notice, the session link and the trail, and no terminal", () => {
    const owner = { name: "plain-shell", sessionId: "202561b6" };
    const html = renderToString(
      <TerminalApp jobId="" owner={owner} notice={{ kind: "no-pty", ...owner, online: true }} location="/my/terminal/202561b6" />,
    );
    expect(html).toContain('id="terminal-notice"');
    expect(html).toContain('href="/my/session/202561b6"');
    expect(html).toContain("Terminal");
    expect(html).not.toContain('id="terminal-host"');
  });
});
