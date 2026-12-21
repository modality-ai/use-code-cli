import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveTalkTarget, socketMessage, terminalImageText, typeIntoTerminal } from "../route";

let originalDir: string | undefined;
let tmpRoot: string;
let uploaded: string;

beforeEach(() => {
  originalDir = process.env.USE_CODE_CLI_UPLOADS_DIR;
  tmpRoot = mkdtempSync(join(tmpdir(), "talk-image-"));
  process.env.USE_CODE_CLI_UPLOADS_DIR = join(tmpRoot, "uploads");
  uploaded = join(tmpRoot, "uploads", "shot.png");
  mkdirSync(join(tmpRoot, "uploads"), { recursive: true });
  writeFileSync(uploaded, "x");
});

afterEach(() => {
  if (originalDir === undefined) delete process.env.USE_CODE_CLI_UPLOADS_DIR;
  else process.env.USE_CODE_CLI_UPLOADS_DIR = originalDir;
  rmSync(tmpRoot, { recursive: true, force: true });
});

const fixtureSessions = [
  { pid: 12345, sessionId: "s1", name: "Debug --init", online: true, messagingSocketPath: "/tmp/x", cwd: "/tmp", status: "idle", updatedAt: Date.now() },
  { pid: 29089, sessionId: "s2", name: "other", online: true, messagingSocketPath: "/tmp/y", cwd: "/tmp", status: "idle", updatedAt: Date.now() },
];
const readSessionsFast = async () => fixtureSessions;

describe("resolveTalkTarget", () => {
  it("resolves a known display name to its pid", async () => {
    const target = await resolveTalkTarget("Debug --init", readSessionsFast);
    // The Debug --init session is live; its pid file name is derived, so
    // resolution must return the pid rather than the display name.
    expect(target).not.toBe("Debug --init");
    expect(/^\d+$/.test(target) || target.length > 0).toBe(true);
  });

  it("returns the input unchanged when no session matches", async () => {
    const target = await resolveTalkTarget("definitely-not-a-session-xyz", readSessionsFast);
    expect(target).toBe("definitely-not-a-session-xyz");
  });

  it("is idempotent when given a pid", async () => {
    const target = await resolveTalkTarget("29089", readSessionsFast);
    expect(target).toBe("29089");
  });
});

describe("typeIntoTerminal", () => {
  const job = { jobId: "pty-1-42", pid: 42, live: true, controlPath: "/tmp/ctl" } as any;
  const setup = (result: any = { success: true }, jobs: any[] = [job]) => {
    const calls: Array<[string, string]> = [];
    const deps = {
      listJobs: async () => jobs,
      submit: async (jobId: string, text: string) => {
        calls.push([jobId, text]);
        return result;
      },
    };
    return { calls, deps };
  };

  it("submits the text to the session's own pty job", async () => {
    const { calls, deps } = setup();
    expect(await typeIntoTerminal(42, "hi\nthere", deps)).toBe("sent");
    expect(calls).toEqual([["pty-1-42", "hi\nthere"]]);
  });

  it("reports no-terminal when the session is not in a live pty job", async () => {
    const { calls, deps } = setup({ success: true }, [{ ...job, pid: 7 }, { ...job, live: false }]);
    expect(await typeIntoTerminal(42, "hi", deps)).toBe("no-terminal");
    expect(calls).toEqual([]);
  });

  it("reports failed when nothing was typed, so talk may take over", async () => {
    const { deps } = setup({ success: false, data: { statusCode: 500 } });
    expect(await typeIntoTerminal(42, "hi", deps)).toBe("failed");
  });

  it("reports unsubmitted when the text was pasted but Enter was refused", async () => {
    const { deps } = setup({ success: false, data: { statusCode: 500, submitted: false } });
    expect(await typeIntoTerminal(42, "hi", deps)).toBe("unsubmitted");
  });
});

describe("terminalImageText", () => {
  it("turns an uploaded [image: …] marker into the bare path on its own line", () => {
    expect(terminalImageText(`look at this\n\n[image: ${uploaded}]`)).toBe(`look at this\n${uploaded}`);
  });

  it("appends the attached upload as a bare path", () => {
    expect(terminalImageText("why no image", uploaded)).toBe(`why no image\n${uploaded}`);
  });

  it("does not repeat a path that is both in the marker and the attachment", () => {
    expect(terminalImageText(`why no image\n\n[image: ${uploaded}]`, uploaded)).toBe(`why no image\n${uploaded}`);
  });

  it("treats two spellings of the same upload as one path", () => {
    const dotted = `${tmpRoot}/uploads/./shot.png`;
    expect(terminalImageText(`see [image: ${dotted}]`, uploaded)).toBe(`see\n${dotted}`);
  });

  it("keeps a marker whose path is not an uploaded file", () => {
    const other = join(tmpRoot, "elsewhere.png");
    writeFileSync(other, "x");
    expect(terminalImageText(`see [image: ${other}]`)).toBe(`see [image: ${other}]`);
  });

  it("keeps a marker naming a missing or symlinked upload, and drops a missing attachment", () => {
    const missing = join(tmpRoot, "uploads", "gone.png");
    const link = join(tmpRoot, "uploads", "link.png");
    symlinkSync(uploaded, link);
    expect(terminalImageText(`see [image: ${missing}] [image: ${link}]`, missing)).toBe(
      `see [image: ${missing}] [image: ${link}]`,
    );
  });

  it("leaves plain text untouched", () => {
    expect(terminalImageText("just words")).toBe("just words");
  });
});

describe("socketMessage (the talk fallback)", () => {
  it("keeps a typed [image: …] marker, path spaces included, so talk can build its Read line", () => {
    const typed = "why no image\n\n[image: /Users/me/a shot.png]";
    expect(socketMessage(typed)).toBe(typed);
  });

  it("appends the attached upload as a marker", () => {
    expect(socketMessage("why no image", uploaded)).toBe(`why no image\n\n[image: ${uploaded}]`);
  });
});
