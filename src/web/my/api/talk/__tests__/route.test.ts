import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveTalkTarget, socketMessage, terminalImageText } from "../route";
import { typeIntoTerminal } from "../../../../../lib/type-into-terminal";
import { eachCase, named } from "../../../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

let originalDir: string | undefined;
let tmpRoot: string;
let uploaded: string;

beforeEach(() => {
  originalDir = process.env.USE_CODE_CLI_UPLOADS_DIR;
  tmpRoot = mkdtempSync(join(tmpdir(), "talk-image-"));
  testEnv.set("USE_CODE_CLI_UPLOADS_DIR", join(tmpRoot, "uploads"));
  uploaded = join(tmpRoot, "uploads", "shot.png");
  mkdirSync(join(tmpRoot, "uploads"), { recursive: true });
  writeFileSync(uploaded, "x");
});

afterEach(() => {
  if (originalDir === undefined) testEnv.unset("USE_CODE_CLI_UPLOADS_DIR");
  else testEnv.set("USE_CODE_CLI_UPLOADS_DIR", originalDir);
  rmSync(tmpRoot, { recursive: true, force: true });
});

const fixtureSessions = [
  { pid: 12345, sessionId: "s1", name: "Debug --init", online: true, messagingSocketPath: "/tmp/x", cwd: "/tmp", status: "idle", updatedAt: Date.now() },
  { pid: 29089, sessionId: "s2", name: "other", online: true, messagingSocketPath: "/tmp/y", cwd: "/tmp", status: "idle", updatedAt: Date.now() },
];
const readSessionsFast = async () => fixtureSessions;

describe("resolveTalkTarget", () => {
  it("a name becomes its pid; a pid or an unknown name stays as it is", async () => {
    for (const [input, target] of [["Debug --init", "12345"], ["29089", "29089"], ["definitely-not-a-session-xyz", "definitely-not-a-session-xyz"]] as const) {
      await named(input, async () => expect(await resolveTalkTarget(input, readSessionsFast)).toBe(target));
    }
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

  it("types into the session's own live pty job, never into another one", async () => {
    await named("submits the text to the session's own pty job", async () => {
      const { calls, deps } = setup();
      expect(await typeIntoTerminal(42, "hi\nthere", deps)).toBe("sent");
      expect(calls).toEqual([["pty-1-42", "hi\nthere"]]);
    });
    await named("reports no-terminal when the session is not in a live pty job", async () => {
      const { calls, deps } = setup({ success: true }, [{ ...job, pid: 7 }, { ...job, live: false }]);
      expect(await typeIntoTerminal(42, "hi", deps)).toBe("no-terminal");
      expect(calls).toEqual([]);
    });
  });

  it("a refused submit says whether anything was typed", async () => {
    await named("reports failed when nothing was typed, so talk may take over", async () => {
      const { deps } = setup({ success: false, data: { statusCode: 500 } });
      expect(await typeIntoTerminal(42, "hi", deps)).toBe("failed");
    });
    await named("reports unsubmitted when the text was pasted but Enter was refused", async () => {
      const { deps } = setup({ success: false, data: { statusCode: 500, submitted: false } });
      expect(await typeIntoTerminal(42, "hi", deps)).toBe("unsubmitted");
    });
  });
});

describe("terminalImageText", () => {
  it("an uploaded image becomes its bare path on its own line, once", () => {
    const dotted = `${tmpRoot}/uploads/./shot.png`;
    eachCase<[input: [string, string?], out: string]>({
      "[image: …] marker": [[`look at this\n\n[image: ${uploaded}]`], `look at this\n${uploaded}`],
      attachment: [["why no image", uploaded], `why no image\n${uploaded}`],
      "both the marker and the attachment": [[`why no image\n\n[image: ${uploaded}]`, uploaded], `why no image\n${uploaded}`],
      "two spellings of one path": [[`see [image: ${dotted}]`, uploaded], `see\n${dotted}`],
    }, ([input, out]) => expect(terminalImageText(...input)).toBe(out));
  });

  it("anything that is not an uploaded file stays as typed, and a missing attachment is dropped", () => {
    const other = join(tmpRoot, "elsewhere.png");
    writeFileSync(other, "x");
    const missing = join(tmpRoot, "uploads", "gone.png");
    const link = join(tmpRoot, "uploads", "link.png");
    symlinkSync(uploaded, link);
    eachCase<[text: string, attached?: string]>({
      "outside the uploads dir": [`see [image: ${other}]`],
      "missing or symlinked upload": [`see [image: ${missing}] [image: ${link}]`, missing],
      "plain text": ["just words"],
    }, ([text, attached]) => expect(terminalImageText(text, attached)).toBe(text));
  });
});

describe("socketMessage (the talk fallback)", () => {
  it("keeps a typed [image: …] marker, path spaces included, and appends an attachment as one", () => {
    const typed = "why no image\n\n[image: /Users/me/a shot.png]";
    expect(socketMessage(typed)).toBe(typed);
    expect(socketMessage("why no image", uploaded)).toBe(`why no image\n\n[image: ${uploaded}]`);
  });
});
