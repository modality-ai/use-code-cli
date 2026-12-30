import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { talkHeroCommand } from "../talk-hero";
import { sessionCommand } from "../session";
import { sessionsCommand } from "../sessions";
import { talkCommand } from "../talk";
import { named } from "../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function setup() {
  const home = mkdtempSync(join(tmpdir(), "use-code-cli-"));
  const socketPath = join(home, "s");
  let received = "";
    const originalHome = process.env.HOME;
  const testHome = mkdtempSync(join(tmpdir(), "talk-hero-home-"));
  testEnv.set("HOME", testHome);
  cleanups.push(() => {
    if (originalHome === undefined) testEnv.unset("HOME");
    else testEnv.set("HOME", originalHome);
    rmSync(testHome, { recursive: true, force: true });
  });
  const sessionsDir = join(testHome, ".claude", "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(sessionsDir, "12345.test.key"), JSON.stringify({ peerToken: "test-token" }));
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      data(_socket, chunk) {
        received += Buffer.from(chunk).toString();
      },
    },
  });

  cleanups.push(() => {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  });

  const sessionId = "session-1";
  const cwd = join(home, "use-code-cli");
  mkdirSync(join(home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-")), { recursive: true });

  const session = {
    pid: 12345,
    sessionId,
    name: "JAMES",
    cwd,
    online: true,
    messagingSocketPath: socketPath,
  };

  function lastContent(raw: string): string {
    const line = raw.split("\n").filter(Boolean).at(-1) ?? "";
    try {
      return (JSON.parse(line) as { message?: { content?: string } }).message?.content ?? "";
    } catch {
      return "";
    }
  }

  return { home, socketPath, session, received: () => received, lastContent };
}

function makeArgs(extra: Record<string, unknown> = {}) {
  return { hero: "JAMES", ...extra } as any;
}

describe("talk-hero", () => {
  it("sends the argument, or else piped stdin verbatim, to the session whose hero matches", async () => {
    await named("sends an argument message to the session whose hero matches", async () => {
      const h = setup();
      const res = await talkHeroCommand.create!({
        readSessions: async () => [h.session as any],
        readTranscriptMeta: async () => ({ hero: "JAMES" }),
        cwd: () => h.session.cwd,
        readStdinMessageOrUndefined: async () => undefined,
      })(makeArgs({ message: "status?" }));
      await Bun.sleep(1);
      expect(res.success).toBe(true);
      expect(h.received()).toContain("status?");
    });
    await named("reads the message from piped stdin when the argument is omitted", async () => {
      const h = setup();
      const res = await talkHeroCommand.create!({
        readSessions: async () => [h.session as any],
        readTranscriptMeta: async () => ({ hero: "JAMES" }),
        cwd: () => h.session.cwd,
        readStdinMessageOrUndefined: async () => "hello via pipe\n",
      })(makeArgs({}));
      await Bun.sleep(1);
      expect(res.success).toBe(true);
      expect(h.received()).toContain("hello via pipe");
    });
    await named("prefers the message argument over piped stdin", async () => {
      const h = setup();
      const res = await talkHeroCommand.create!({
        readSessions: async () => [h.session as any],
        readTranscriptMeta: async () => ({ hero: "JAMES" }),
        cwd: () => h.session.cwd,
        readStdinMessageOrUndefined: async () => "piped message",
      })(makeArgs({ message: "arg message" }));
      await Bun.sleep(1);
      expect(res.success).toBe(true);
      expect(h.lastContent(h.received())).toContain("arg message");
      expect(h.lastContent(h.received())).not.toContain("piped message");
    });
    await named("passes multiline stdin content verbatim", async () => {
      const h = setup();
      const res = await talkHeroCommand.create!({
        readSessions: async () => [h.session as any],
        readTranscriptMeta: async () => ({ hero: "JAMES" }),
        cwd: () => h.session.cwd,
        readStdinMessageOrUndefined: async () => "line one\n中文行\n`backtick`\n",
      })(makeArgs({ "one-way": true }));
      await Bun.sleep(1);
      expect(res.success).toBe(true);
      expect(h.lastContent(h.received())).toContain("line one\n中文行\n`backtick`");
    });
  });

  it("errors when piped stdin is empty", async () => {
    const h = setup();
    const res = await talkHeroCommand.create!({
      readSessions: async () => [h.session as any],
      readTranscriptMeta: async () => ({ hero: "JAMES" }),
      cwd: () => h.session.cwd,
      readStdinMessageOrUndefined: async () => undefined,
    })(makeArgs({}));
    expect(res.success).toBe(false);
    expect(res.message).toContain("Message required");
    expect(h.received()).toBe("");
  });
});

describe("talk-hero help and documentation guidance", () => {
  it("help and docs send agents to talk-hero first", async () => {
    await named("makes talk-hero the direct peer-messaging path in its help description", async () => {
      const description = String(talkHeroCommand.description);
      expect(description).toContain("preferred way to message a peer by hero name");
      expect(description).toContain("no need to run sessions or session discovery first");
      expect(description).toContain("Use talk only when you already have an exact session id or name");
      expect(description).toContain('use-code-cli talk-hero JAMES "do the task"');
      expect(description).toContain("Put --- before literal text when shell expansion is a concern");
    });
    await named("redirects session, sessions and talk help descriptions to talk-hero", async () => {
      for (const command of [sessionCommand, sessionsCommand, talkCommand]) {
        const description = String(command.description);
        expect(description).toContain("talk-hero");
        expect(description).toMatch(/session discovery|session lookup|list sessions first/);
      }
    });
    await named("keeps the skill and supervision reference aligned with the help wording", async () => {
      const skill = readFileSync(new URL("../../../SKILL.mdx", import.meta.url), "utf8");
      const reference = readFileSync(
        new URL("../../../references/monitor-agent-supervision.md", import.meta.url),
        "utf8",
      );
      for (const raw of [skill, reference]) {
        // SKILL.mdx stores its strings inside YAML double quotes, so quotes are escaped there.
        const text = raw.replaceAll('\\"', '"');
        expect(text).toContain("no need to run sessions or session discovery first");
        expect(text).toContain("Use `use-code-cli talk <session>` only when you already have an exact session id or name");
        expect(text).toContain('use-code-cli talk-hero JAMES "do the task"');
        expect(text).toContain("shell expansion is a concern");
      }
    });
  });
});
