import { beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bracketedPaste } from "../bracketed-paste";
import { assistantTextOf, EXPLAIN_QUESTION, explainImage, lastAssistantText } from "../pixels-explain";
import { named } from "./named-cases";

describe("pixels-explain: transcript parsing", () => {
  it("reads the text blocks of an assistant entry and ignores the rest", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "A red box." }, { type: "tool_use", name: "Read" }] },
    });
    expect(assistantTextOf(line)).toBe("A red box.");
    expect(assistantTextOf(JSON.stringify({ type: "user", message: { content: "hi" } }))).toBeUndefined();
    expect(assistantTextOf("not json")).toBeUndefined();
  });

  it("takes the last assistant text in a transcript", () => {
    const transcript = [
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "first" }] } }),
      JSON.stringify({ type: "user", message: { content: "next" } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "second" }] } }),
    ].join("\n");
    expect(lastAssistantText(transcript)).toBe("second");
    expect(lastAssistantText("")).toBeUndefined();
  });
});

describe("pixels-explain: wording", () => {
  it("pastes the path alone, so Claude Code attaches it as an image", () => {
    expect(bracketedPaste("/tmp/a b.png")).toBe("\x1b[200~/tmp/a b.png\x1b[201~");
    // An ESC in the path must not end the paste early.
    expect(bracketedPaste("/tmp/a\x1b[201~b.png")).toBe("\x1b[200~/tmp/a[201~b.png\x1b[201~");
  });
});

describe("pixels-explain: the explain flow", () => {
  const image = join(mkdtempSync(join(tmpdir(), "pixels-explain-")), "explain-test.png");
  beforeAll(async () => { await Bun.write(image, "not really a png"); });

  const line = (text: string) => JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } });

  it("creates the session, pastes the image, then the question, and returns the new reply", async () => {
    const steps: string[] = [];
    let polls = 0;
    const r = await explainImage(image, {
      createSession: async () => ({ success: true, data: { sessionId: "s-1" } }),
      lookupSession: async (id) => (id === "s-1" ? { jobId: "pty-1" } : {}),
      pasteImage: async ({ jobId, path }) => { steps.push(`image ${jobId} ${path}`); return { success: true }; },
      submit: async ({ jobId, text }) => { steps.push(`submit ${jobId} ${text}`); return { success: true }; },
      readTranscript: async () => {
        polls++;
        return polls < 3 ? line("old answer") : `${line("old answer")}\n${line("A red box on white.")}`;
      },
      sleep: async () => {},
      pollMs: 1,
      timeoutMs: 10_000,
    });
    expect(r.ok).toBe(true);
    expect(r.reply).toBe("A red box on white.");
    expect(steps).toEqual([`image pty-1 ${image}`, `submit pty-1 ${EXPLAIN_QUESTION}`]);
  });

  it("stops before the question when there is no image, no pty job or no paste", async () => {
    await named("does not ask the question when the image paste is refused", async () => {
      let submitted = false;
      const r = await explainImage(image, {
        createSession: async () => ({ success: true, data: { sessionId: "s-1" } }),
        lookupSession: async () => ({ jobId: "pty-1" }),
        pasteImage: async () => ({ success: false, message: "job did not accept input" }),
        submit: async () => { submitted = true; return { success: true }; },
        readTranscript: async () => "",
        sleep: async () => {},
      });
      expect(r.ok).toBe(false);
      expect(r.error).toBe("job did not accept input");
      expect(submitted).toBe(false);
    });
    await named("stops before pasting when the session has no pty job", async () => {
      let submitted = false;
      const r = await explainImage(image, {
        createSession: async () => ({ success: true, data: { sessionId: "s-1" } }),
        lookupSession: async () => ({}),
        pasteImage: async () => ({ success: true }),
        submit: async () => { submitted = true; return { success: true }; },
      });
      expect(r.ok).toBe(false);
      expect(submitted).toBe(false);
      expect(r.error).toContain("not running yet");
    });
    await named("fails clearly for a missing image", async () => {
      const r = await explainImage("/tmp/definitely-not-here.png", {});
      expect(r.ok).toBe(false);
      expect(r.error).toContain("Image not found");
    });
  });

  it("text written mid-turn is not the reply, busy or waiting", async () => {
    await named("waits out text written while the session is still busy", async () => {
      let polls = 0;
      const r = await explainImage(image, {
        createSession: async () => ({ success: true, data: { sessionId: "s-1" } }),
        lookupSession: async () => ({ jobId: "pty-1", status: polls < 4 ? "busy" : "idle" }),
        pasteImage: async () => ({ success: true }),
        submit: async () => ({ success: true }),
        readTranscript: async () => {
          polls++;
          if (polls === 1) return "";
          return polls < 4 ? line("Let me look at the image.") : `${line("Let me look at the image.")}\n${line("A red box on white.")}`;
        },
        sleep: async () => {},
        pollMs: 1,
        timeoutMs: 10_000,
      });
      expect(r.reply).toBe("A red box on white.");
    });
    await named("does not take mid-turn text while the session waits on a permission prompt", async () => {
      let polls = 0;
      const r = await explainImage(image, {
        createSession: async () => ({ success: true, data: { sessionId: "s-1" } }),
        lookupSession: async () => ({ jobId: "pty-1", status: polls < 4 ? "waiting" : "idle" }),
        pasteImage: async () => ({ success: true }),
        submit: async () => ({ success: true }),
        readTranscript: async () => {
          polls++;
          if (polls === 1) return "";
          return polls < 4 ? line("Let me read the file.") : `${line("Let me read the file.")}\n${line("A red box on white.")}`;
        },
        sleep: async () => {},
        pollMs: 1,
        timeoutMs: 10_000,
      });
      expect(r.reply).toBe("A red box on white.");
    });
  });

  it("accepts a reply identical to the previous one", async () => {
    let polls = 0;
    const r = await explainImage(image, {
      createSession: async () => ({ success: true, data: { sessionId: "s-1" } }),
      lookupSession: async () => ({ jobId: "pty-1", status: "idle" }),
      pasteImage: async () => ({ success: true }),
      submit: async () => ({ success: true }),
      readTranscript: async () => {
        polls++;
        return polls < 2 ? line("A red box.") : `${line("A red box.")}\n${line("A red box.")}`;
      },
      sleep: async () => {},
      pollMs: 1,
      timeoutMs: 10_000,
    });
    expect(r.ok).toBe(true);
    expect(r.reply).toBe("A red box.");
  });

  it("times out when the session never answers", async () => {
    const r = await explainImage(image, {
      createSession: async () => ({ success: true, data: { sessionId: "s-1" } }),
      lookupSession: async () => ({ jobId: "pty-1" }),
      pasteImage: async () => ({ success: true }),
      submit: async () => ({ success: true }),
      readTranscript: async () => line("old answer"),
      sleep: async () => {},
      pollMs: 1,
      timeoutMs: 5,
    });
    expect(r.ok).toBe(false);
    expect(r.timedOut).toBe(true);
    expect(r.error).toContain("No reply");
  });
});
