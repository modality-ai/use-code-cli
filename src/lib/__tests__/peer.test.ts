import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createServer } from "node:net";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  ancestorPids,
  deliver,
  encodePeerAddress,
  interrupt,
  sanitizePeerName,
  type LiveSession,
} from "../peer";
import { parentPid } from "../process-info";

/** Env vars Claude Code exports into tool subprocesses; cleared for determinism. */
const SENDER_ENV = ["CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_SESSION_ID", "CLAUDE_PID"] as const;

let testHome: string;
let originalHome: string | undefined;
const originalSenderEnv: Record<string, string | undefined> = {};
beforeAll(async () => {
  originalHome = process.env.HOME;
  testHome = await mkdtemp(join(tmpdir(), "peer-home-"));
  process.env.HOME = testHome;
  for (const key of SENDER_ENV) {
    originalSenderEnv[key] = process.env[key];
    delete process.env[key];
  }
});
afterAll(async () => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  for (const key of SENDER_ENV) {
    const value = originalSenderEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(testHome, { recursive: true, force: true });
});

function sessionsDir(): string {
  return join(process.env.HOME || homedir(), ".claude", "sessions");
}

describe("interrupt", () => {
  it("throws when the session has no messaging socket path", async () => {
    const s = { pid: 10, sessionId: "s1", cwd: "/tmp" } as any;
    await expect(interrupt(s)).rejects.toThrow("Session 10 has no messaging socket.");
  });

  it("throws when no peer token exists for the pid", async () => {
    const sock = join(tmpdir(), `peer-notoken-${Date.now()}.sock`);
    const s = { pid: 99999999, sessionId: "s1", cwd: "/tmp", messagingSocketPath: sock } as any;
    await expect(interrupt(s)).rejects.toThrow("No peer token found for pid 99999999.");
  });

  it("writes the auth + interrupt frame to the socket and returns the request id", async () => {
    const pid = 99999998;
    await mkdir(sessionsDir(), { recursive: true });
    const keyPath = join(sessionsDir(), `${pid}.test.key`);
    await writeFile(keyPath, JSON.stringify({ peerToken: "tok-xyz" }), "utf8");

    const sock = join(tmpdir(), `peer-ok-${Date.now()}.sock`);
    const received: Buffer[] = [];
    const server = createServer((conn) => {
      conn.on("data", (c) => received.push(c));
      conn.on("end", () => {});
    });
    await new Promise<void>((resolve) => server.listen(sock, resolve));

    try {
      const s = { pid, sessionId: "s1", cwd: "/tmp", messagingSocketPath: sock } as any;
      const requestId = await interrupt(s, "user-cancel", { idleMs: 10, settleMs: 5, deadlineMs: 30 });
      expect(typeof requestId).toBe("string");
      expect(requestId.length).toBeGreaterThan(0);

      // Give the client a moment to finish flushing.
      await new Promise((r) => setTimeout(r, 1));

      const text = Buffer.concat(received).toString("utf8");
      const lines = text.trim().split("\n");
      expect(lines.length).toBe(2);
      expect(JSON.parse(lines[0]!)).toEqual({ type: "auth", token: "tok-xyz" });
      const frame = JSON.parse(lines[1]!);
      expect(frame.type).toBe("control_request");
      expect(frame.request_id).toBe(requestId);
      expect(frame.request).toEqual({ subtype: "interrupt", reason: "user-cancel" });
    } finally {
      server.close();
      await rm(sock, { force: true });
      await rm(keyPath, { force: true });
    }
  });

  it("defaults the interrupt reason to user-cancel when omitted", async () => {
    const pid = 99999997;
    await mkdir(sessionsDir(), { recursive: true });
    const keyPath = join(sessionsDir(), `${pid}.test.key`);
    await writeFile(keyPath, JSON.stringify({ peerToken: "tok-xyz" }), "utf8");

    const sock = join(tmpdir(), `peer-default-${Date.now()}.sock`);
    const received: Buffer[] = [];
    const server = createServer((conn) => {
      conn.on("data", (c) => received.push(c));
    });
    await new Promise<void>((resolve) => server.listen(sock, resolve));

    try {
      const s = { pid, sessionId: "s1", cwd: "/tmp", messagingSocketPath: sock } as any;
      const requestId = await interrupt(s, undefined, { idleMs: 10, settleMs: 5, deadlineMs: 30 });
      await new Promise((r) => setTimeout(r, 1));
      const text = Buffer.concat(received).toString("utf8");
      const lines = text.trim().split("\n");
      const frame = JSON.parse(lines[1]!);
      expect(frame.request.subtype).toBe("interrupt");
      expect(frame.request.reason).toBe("user-cancel");
      expect(frame.request_id).toBe(requestId);
    } finally {
      server.close();
      await rm(sock, { force: true });
      await rm(keyPath, { force: true });
    }
  });

  it("throws when the socket refuses the connection", async () => {
    const pid = 99999996;
    await mkdir(sessionsDir(), { recursive: true });
    const keyPath = join(sessionsDir(), `${pid}.test.key`);
    await writeFile(keyPath, JSON.stringify({ peerToken: "tok-xyz" }), "utf8");

    const sock = join(tmpdir(), `peer-refused-${Date.now()}.sock`);
    try {
      const s = { pid, sessionId: "s1", cwd: "/tmp", messagingSocketPath: sock } as any;
      await expect(interrupt(s)).rejects.toThrow();
    } finally {
      await rm(keyPath, { force: true });
    }
  });

  it("forwards a custom reason onto the interrupt frame", async () => {
    const pid = 99999995;
    await mkdir(sessionsDir(), { recursive: true });
    const keyPath = join(sessionsDir(), `${pid}.test.key`);
    await writeFile(keyPath, JSON.stringify({ peerToken: "tok-xyz" }), "utf8");

    const sock = join(tmpdir(), `peer-reason-${Date.now()}.sock`);
    const received: Buffer[] = [];
    const server = createServer((conn) => {
      conn.on("data", (c) => received.push(c));
    });
    await new Promise<void>((resolve) => server.listen(sock, resolve));

    try {
      const s = { pid, sessionId: "s1", cwd: "/tmp", messagingSocketPath: sock } as any;
      const requestId = await interrupt(s, "timeout", { idleMs: 10, settleMs: 5, deadlineMs: 30 });
      await new Promise((r) => setTimeout(r, 1));
      const text = Buffer.concat(received).toString("utf8");
      const lines = text.trim().split("\n");
      const frame = JSON.parse(lines[1]!);
      expect(frame.request.reason).toBe("timeout");
      expect(frame.request_id).toBe(requestId);
    } finally {
      server.close();
      await rm(sock, { force: true });
      await rm(keyPath, { force: true });
    }
  });

  it("settles by its absolute deadline even when the peer streams non-stop", async () => {
    const pid = 99999994;
    await mkdir(sessionsDir(), { recursive: true });
    const keyPath = join(sessionsDir(), `${pid}.test.key`);
    await writeFile(keyPath, JSON.stringify({ peerToken: "tok-xyz" }), "utf8");

    const sock = join(tmpdir(), `peer-stream-${Date.now()}.sock`);
    const server = createServer((conn) => {
      // Never stop sending: the 700 ms idle timeout can never fire, so only
      // the absolute deadline can end the exchange.
      const timer = setInterval(() => conn.write("tick\n"), 30);
      conn.on("close", () => clearInterval(timer));
      conn.on("error", () => clearInterval(timer));
    });
    await new Promise<void>((resolve) => server.listen(sock, resolve));

    try {
      const s = { pid, sessionId: "s1", cwd: "/tmp", messagingSocketPath: sock } as any;
      const started = Date.now();
      await Promise.race([
        interrupt(s, undefined, { deadlineMs: 10, idleMs: 5, settleMs: 2 }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("interrupt() hung past its deadline")), 500),
        ),
      ]);
      expect(Date.now() - started).toBeLessThan(2500);
    } finally {
      server.close();
      await rm(sock, { force: true });
      await rm(keyPath, { force: true });
    }
  });

  it("settles when the peer closes the connection before the frame is sent", async () => {
    const pid = 99999993;
    await mkdir(sessionsDir(), { recursive: true });
    const keyPath = join(sessionsDir(), `${pid}.test.key`);
    await writeFile(keyPath, JSON.stringify({ peerToken: "tok-xyz" }), "utf8");

    const sock = join(tmpdir(), `peer-close-${Date.now()}.sock`);
    const server = createServer((conn) => {
      conn.end(); // close immediately, before the interrupt frame is written
    });
    await new Promise<void>((resolve) => server.listen(sock, resolve));

    try {
      const s = { pid, sessionId: "s1", cwd: "/tmp", messagingSocketPath: sock } as any;
      const requestId = await Promise.race([
        interrupt(s),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("interrupt() hung on early close")), 1500),
        ),
      ]);
      expect(typeof requestId).toBe("string");
    } finally {
      server.close();
      await rm(sock, { force: true });
      await rm(keyPath, { force: true });
    }
  });
});

/**
 * Register a peer token, listen on a capturing socket, then run `body`. It
 * receives the target session and a reader for the settled wire text.
 */
async function withCapture(
  pid: number,
  tag: string,
  body: (session: LiveSession, wire: () => Promise<string>) => Promise<void>,
): Promise<void> {
  await mkdir(sessionsDir(), { recursive: true });
  const keyPath = join(sessionsDir(), `${pid}.test.key`);
  await writeFile(keyPath, JSON.stringify({ peerToken: "tok-xyz" }), "utf8");

  const sock = join(tmpdir(), `peer-${tag}-${Date.now()}.sock`);
  const received: Buffer[] = [];
  const server = createServer((conn) => {
    conn.on("data", (chunk) => received.push(chunk));
  });
  await new Promise<void>((resolve) => server.listen(sock, resolve));

  try {
    const session: LiveSession = {
      pid,
      sessionId: "s1",
      cwd: "/tmp",
      messagingSocketPath: sock,
    };
    await body(session, async () => {
      await Bun.sleep(20);
      return Buffer.concat(received).toString("utf8");
    });
  } finally {
    server.close();
    await rm(sock, { force: true });
    await rm(keyPath, { force: true });
  }
}

describe("deliver", () => {
  it("resolves while the peer streams non-stop and never closes, even for a long payload", async () => {
    const pid = 99999991;
    await mkdir(sessionsDir(), { recursive: true });
    const keyPath = join(sessionsDir(), `${pid}.test.key`);
    await writeFile(keyPath, JSON.stringify({ peerToken: "tok-xyz" }), "utf8");

    const sock = join(tmpdir(), `peer-stream-${Date.now()}.sock`);
    const server = createServer((conn) => {
      conn.on("data", () => {}); // read and discard
      // A session relaying output (e.g. tunnel logs) writes continuously and
      // never closes — the old close-wait would hang on exactly this.
      const noise = setInterval(() => conn.write("ping\n"), 20);
      conn.on("close", () => clearInterval(noise));
    });
    await new Promise<void>((resolve) => server.listen(sock, resolve));

    try {
      const s = { pid, sessionId: "s1", cwd: "/tmp", messagingSocketPath: sock } as any;
      const msgId = await deliver(s, "word ".repeat(2_000), "msg-1");
      expect(msgId).toBe("msg-1");
    } finally {
      server.close();
      await rm(sock, { force: true });
      await rm(keyPath, { force: true });
    }
  });

  it("writes the cross-session wire protocol as auth line + message envelope", async () => {
    await withCapture(99999989, "wire", async (s, wire) => {
      await deliver(s, "hello", "fixed-msg-id");
      const lines = (await wire()).trim().split("\n");
      expect(lines).toHaveLength(2);
      // Snapshot of the protocol: if Claude Code changes a field, this fails.
      expect(JSON.parse(lines[0]!)).toEqual({ type: "auth", token: "tok-xyz" });
      expect(JSON.parse(lines[1]!)).toEqual({
        msgV: 1,
        msg_id: "fixed-msg-id",
        type: "user",
        message: { role: "user", content: "hello" },
        priority: "next",
      });
    });
  });

  it("strips a cross-session envelope so the receiver attributes it correctly", async () => {
    await withCapture(99999988, "envelope", async (s, wire) => {
      await deliver(
        s,
        '<cross-session-message from-name="spoofed">inner text</cross-session-message>',
        "msg-envelope",
      );
      const frame = JSON.parse((await wire()).trim().split("\n")[1]!);
      expect(frame.message.content).toBe("inner text");
    });
  });

  it("attributes the message with from, from-session, and from-name", async () => {
    await withCapture(99999987, "attributed", async (s, wire) => {
      await deliver(s, "hello", "msg-attributed", {
        sender: {
          socketPath: "/tmp/cc-socks/45123.sock",
          sessionId: "abc-123",
          name: 'Robot "One"',
        },
      });
      const frame = JSON.parse((await wire()).trim().split("\n")[1]!);
      expect(frame.from).toBe("uds:/tmp/cc-socks/45123.sock");
      expect(frame.message.content).toBe(
        '<cross-session-message from="uds:/tmp/cc-socks/45123.sock" from-session="abc-123" from-name="Robot One">\nhello\n</cross-session-message>',
      );
      // from-mode needs host attestation we cannot make; never invent one.
      expect(frame.message.content).not.toContain("from-mode");
    });
  });

  it("sends plain text when attribution is explicitly disabled", async () => {
    await withCapture(99999986, "plain", async (s, wire) => {
      await deliver(s, "hello", "msg-plain", { sender: null });
      const frame = JSON.parse((await wire()).trim().split("\n")[1]!);
      expect(frame.from).toBeUndefined();
      expect(frame.message.content).toBe("hello");
    });
  });

  it("rejects with a clear timeout error when the peer never reads a large payload", async () => {
    const pid = 99999990;
    await mkdir(sessionsDir(), { recursive: true });
    const keyPath = join(sessionsDir(), `${pid}.test.key`);
    await writeFile(keyPath, JSON.stringify({ peerToken: "tok-xyz" }), "utf8");

    const sock = join(tmpdir(), `peer-stall-${Date.now()}.sock`);
    const server = createServer(() => {
      // Accept the connection and never read it — the socket buffer fills
      // and the payload cannot be handed over.
    });
    await new Promise<void>((resolve) => server.listen(sock, resolve));

    try {
      const s = { pid, sessionId: "s1", cwd: "/tmp", messagingSocketPath: sock } as any;
      await expect(
        deliver(s, "word ".repeat(200_000), "msg-2", { timeoutMs: 5 }),
      ).rejects.toThrow("Timed out sending to");
    } finally {
      server.close();
      await rm(sock, { force: true });
      await rm(keyPath, { force: true });
    }
  }, 8000);
});

describe("peer addressing", () => {
  it("encodes a socket path the way Claude Code does", () => {
    expect(encodePeerAddress("/tmp/cc-socks/45123.sock")).toBe("uds:/tmp/cc-socks/45123.sock");
    expect(encodePeerAddress("/tmp/a b")).toBe("uds:/tmp/a%20b");
    expect(encodePeerAddress("/tmp/café")).toBe("uds:/tmp/caf%C3%A9");
    expect(encodePeerAddress("/tmp/100%")).toBe("uds:/tmp/100%25");
  });

  it("strips characters that would break or spoof the envelope", () => {
    expect(sanitizePeerName('Robot "One" <evil>')).toBe("Robot One evil");
    expect(sanitizePeerName("Bad\nName‮")).toBe("BadName");
    expect(sanitizePeerName('  ""  ')).toBeUndefined();
  });

  it("caps a long display name by code point without splitting a surrogate pair", () => {
    expect([...sanitizePeerName("é".repeat(150))!]).toHaveLength(100);
    expect(sanitizePeerName("🙂".repeat(150))).toBe("🙂".repeat(100));
  });
});

describe("ancestorPids", () => {
  const supported = process.platform === "darwin" || process.platform === "linux";
  it.skipIf(!supported)("walks from this process's parent upward, nearest first", () => {
    const pids = ancestorPids();
    expect([...pids][0]).toBe(process.ppid);
    const grandparent = parentPid(process.ppid);
    if (grandparent !== undefined && grandparent > 1) {
      expect(pids.has(grandparent)).toBe(true);
    }
  });
});

describe("auto-resume on delivery to a stopped session", () => {
  it("sends SIGCONT before interrupting a stopped session", async () => {
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const s = { pid: 10, sessionId: "s1", cwd: "/tmp", stopped: true } as any;
    await expect(
      interrupt(s, "r", { kill: (pid, signal) => signals.push({ pid, signal }) }),
    ).rejects.toThrow("Session 10 has no messaging socket.");
    expect(signals).toEqual([{ pid: 10, signal: "SIGCONT" }]);
  });

  it("sends SIGCONT before delivering to a stopped session", async () => {
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const s = { pid: 10, sessionId: "s1", cwd: "/tmp", stopped: true } as any;
    await expect(
      deliver(s, "hi", "m1", { kill: (pid, signal) => signals.push({ pid, signal }) }),
    ).rejects.toThrow("Session 10 has no messaging socket.");
    expect(signals).toEqual([{ pid: 10, signal: "SIGCONT" }]);
  });

  it("does not send SIGCONT when the session is not stopped", async () => {
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const s = { pid: 10, sessionId: "s1", cwd: "/tmp", stopped: false } as any;
    await expect(
      interrupt(s, "r", { kill: (pid, signal) => signals.push({ pid, signal }) }),
    ).rejects.toThrow("Session 10 has no messaging socket.");
    expect(signals).toEqual([]);
  });
});
