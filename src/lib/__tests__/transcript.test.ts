import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readInstruction } from "../image-attach-text";
import { parseTranscript } from "../transcript";
import { inTurn } from "./named-cases";
import { scopedEnv } from "../testing/scoped-env";

const testEnv = scopedEnv();

describe("parseTranscript", () => {
  it("empty input and malformed lines give nothing", () => inTurn({
    "returns empty array for empty input": () => {
      expect(parseTranscript([])).toEqual([]);
    },
    "skips malformed lines": () => {
      expect(parseTranscript(["not json", "{bad", ""])).toEqual([]);
    },
  }));

  it("text messages of both roles, as a string or as blocks", () => inTurn({
    "parses a simple user text message": () => {
      const lines = [JSON.stringify({ type: "user", message: { content: "hello" } })];
      const out = parseTranscript(lines);
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ role: "user", text: "hello" });
    },
    "parses a user message with text blocks": () => {
      const lines = [JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "hi" }] } })];
      const out = parseTranscript(lines);
      expect(out).toHaveLength(1);
      expect(out[0]!.text).toBe("hi");
    },
    "parses an assistant text message": () => {
      const lines = [JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "reply" }] } })];
      const out = parseTranscript(lines);
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ role: "assistant", text: "reply" });
    },
    "parses assistant string content": () => {
      const lines = [JSON.stringify({ type: "assistant", message: { content: "plain string" } })];
      const out = parseTranscript(lines);
      expect(out).toHaveLength(1);
      expect(out[0]!.text).toBe("plain string");
    },
  }));

  it("keeps a pasted-image turn as one message, without Claude Code's source note", () => {
    const lines = [
      JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "[Image #8]這個呢？" }, { type: "image", source: {} }] } }),
      JSON.stringify({ type: "user", isMeta: true, message: { content: [{ type: "text", text: "[Image: source: /tmp/.use-code-cli/uploads/a b.png]" }] } }),
      // The same text typed by the user (not meta) is a real message.
      JSON.stringify({ type: "user", message: { content: "[Image: source: /tmp/x.png]" } }),
    ];
    const out = parseTranscript(lines);
    expect(out.map((e) => e.text)).toEqual(["[Image #8]這個呢？", "[Image: source: /tmp/x.png]"]);
  });

  describe("one uploaded image sent with a message", () => {
    const uploads = mkdtempSync(join(tmpdir(), "transcript-uploads-"));
    const shot = join(uploads, "shot.png");
    writeFileSync(shot, "x");
    let saved: string | undefined;
    const setUp = () => { saved = process.env.USE_CODE_CLI_UPLOADS_DIR; testEnv.set("USE_CODE_CLI_UPLOADS_DIR", uploads); };
    beforeEach(setUp);
    const tearDown = () => {
      if (saved === undefined) testEnv.unset("USE_CODE_CLI_UPLOADS_DIR");
      else testEnv.set("USE_CODE_CLI_UPLOADS_DIR", saved);
    };
    afterEach(tearDown);
    const pasted = (text: string, note: string) => parseTranscript([
      JSON.stringify({ type: "user", origin: { kind: "human" }, message: { content: [{ type: "text", text }, { type: "image", source: {} }] } }),
      JSON.stringify({ type: "user", isMeta: true, message: { content: [{ type: "text", text: note }] } }),
    ]).map((e) => [e.text, e.image]);

    it("an uploaded image is named on its entry; every other text stays as it is", () => inTurn({
      "is named on the entry, and its place in the text goes": () => {
        expect(pasted("[Image #8]look", `[Image: source: ${shot}]`)).toEqual([["look", "shot.png"]]);
      },
      "leaves every other text as it is: file gone, not an upload, several images": () => {
        expect(pasted("[Image #8]look", `[Image: source: ${join(uploads, "gone.png")}]`)).toEqual([["[Image #8]look", undefined]]);
        expect(pasted("[Image #8]look", "[Image: source: /etc/hosts]")).toEqual([["[Image #8]look", undefined]]);
        expect(pasted("[Image #1][Image #2]look", `[Image: source: ${shot}] [Image: source: ${shot}]`)).toEqual([["[Image #1][Image #2]look", undefined]]);
      },
      "another session's message keeps the Read instruction it was sent": () => {
        const text = `look\n\n[image: ${shot}]\n\n${readInstruction([shot])}`;
        const [e] = parseTranscript([JSON.stringify({ type: "user", origin: { kind: "peer", name: "po", msg_id: "m1" }, message: { content: text } })]);
        expect([e!.text, e!.image]).toEqual([text, undefined]);
      },
    }, async () => { await tearDown(); await setUp(); }));

    /** Claude Code's record of a message typed while the session was busy (2.1.352). */
    const whileBusy = (text: string, ids: number[], paths: string[], origin: unknown = { kind: "human" }) => parseTranscript([
      JSON.stringify({ type: "attachment", attachment: {
        type: "queued_command", commandMode: "prompt", origin, source_uuid: "c1", delivery_id: "d1", humanTurn: true,
        prompt: paths.length ? [{ type: "text", text }, ...paths.map(() => ({ type: "image", source: {} }))] : text,
        ...(ids.length && { imagePasteIds: ids, inlinedImagePaths: paths }),
      } }),
    ]).map((e) => [e.text, e.image, e.sender?.kind]);

    it("a message typed while the session was busy has its picture from its own record", () => inTurn({
      "the picture is named, and its place in the text goes": () => {
        expect(whileBusy("[Image #2] look", [2], [shot])).toEqual([["look", "shot.png", "human"]]);
      },
      "only the picture's own number goes: the same words typed by the person stay": () => {
        expect(whileBusy("[Image #5] as in [Image #2]", [5], [shot])).toEqual([["as in [Image #2]", "shot.png", "human"]]);
      },
      "without a picture the text is as it was typed": () => {
        expect(whileBusy("[Image #2] is what I typed", [], [])).toEqual([["[Image #2] is what I typed", undefined, "human"]]);
        expect(whileBusy("look", [], [])).toEqual([["look", undefined, "human"]]);
      },
      "left as it is: file gone, not an upload, several pictures": () => {
        expect(whileBusy("[Image #2] look", [2], [join(uploads, "gone.png")])).toEqual([["[Image #2] look", undefined, "human"]]);
        expect(whileBusy("[Image #2] look", [2], ["/etc/hosts"])).toEqual([["[Image #2] look", undefined, "human"]]);
        expect(whileBusy("[Image #1] look", [1, 2], [shot])).toEqual([["[Image #1] look", undefined, "human"]]);
        expect(whileBusy("[Image #1] [Image #2] look", [1, 2], [shot, shot])).toEqual([["[Image #1] [Image #2] look", undefined, "human"]]);
      },
      "another session's message gets none": () => {
        expect(whileBusy("[Image #2] look", [2], [shot], { kind: "peer", name: "po", msg_id: "m1" })).toEqual([["[Image #2] look", undefined, "peer"]]);
      },
    }, async () => { await tearDown(); await setUp(); }));
  });

  it("the result's HTML fits the tool: a color diff, or markdown", () => inTurn({
    "sets resultHtml to a color diff for edit tools": () => {
      const lines = [
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "e1", name: "edit", input: { file_path: "/tmp/x", old_string: "a", new_string: "b" } }] } }),
      ];
      const out = parseTranscript(lines);
      const assistant = out.find((e) => e.role === "assistant");
      expect(assistant!.tools![0]!.resultHtml).toContain('<pre class="color-diff">');
    },
    "sets resultHtml to a color diff for write tools": () => {
      const lines = [
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "w1", name: "write", input: { file_path: "/tmp/x", content: "hello" } }] } }),
      ];
      const out = parseTranscript(lines);
      const assistant = out.find((e) => e.role === "assistant");
      expect(assistant!.tools![0]!.resultHtml).toContain('<pre class="color-diff">');
    },
    "renders read results as color-diff keeping the tool's own line numbers": () => {
      const lines = [
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: "/tmp/x" } }] } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "r1", content: "     3\thello\n     4\tworld" }] } }),
      ];
      const out = parseTranscript(lines);
      const assistant = out.find((e) => e.role === "assistant");
      const html = assistant!.tools![0]!.resultHtml!;
      expect(html).toContain('<pre class="color-diff">');
      // single numbering: the tool's own counter survives, no color-diff counter added
      expect(html).toContain("3\thello");
      expect(html).not.toMatch(/\s3\s+3\s/);
    },
    "overrides resultHtml with md for non-diff tools on result": () => {
      const lines = [
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "grep", input: { pattern: "x" } }] } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "file.txt" }] } }),
      ];
      const out = parseTranscript(lines);
      const assistant = out.find((e) => e.role === "assistant");
      expect(assistant!.tools![0]!.resultHtml).toContain("file.txt");
    },
  }));

  it("reasoning tags leave the text, joined with native reasoning in order", () => inTurn({
    "strips reasoning tags from assistant text, keeping visible text": () => {
      const lines = [JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "<think>plan" + "</think>TARGET: done | STATUS: ok" }] } })];
      const out = parseTranscript(lines);
      expect(out).toHaveLength(1);
      expect(out[0]!.text).toBe("TARGET: done | STATUS: ok");
    },
    "joins multiple think blocks with a newline": () => {
      const lines = [JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "<think>first" + "</think>" + "middle" + "<think>second" + "</think>" + "end" }] } })];
      const out = parseTranscript(lines);
      expect(out).toHaveLength(1);
      expect(out[0]!.thinking).toBe("first\nsecond");
      expect(out[0]!.text).toBe("middleend");
    },
    "extracts thinking from assistant string content": () => {
      const lines = [JSON.stringify({ type: "assistant", message: { content: "<think>plan" + "</think>answer" } })];
      const out = parseTranscript(lines);
      expect(out).toHaveLength(1);
      expect(out[0]!.thinking).toBe("plan");
      expect(out[0]!.text).toBe("answer");
      expect(out[0]!.hasThinking).toBe(true);
    },
    "joins tagged and native reasoning in order": () => {
      const lines = [
        JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: OPEN + "tagged" + CLOSE }, { type: "thinking", thinking: "native" }] } }),
      ];
      const out = parseTranscript(lines);
      expect(out[0]!.thinking).toBe("tagged\nnative");
    },
    "strips an unclosed reasoning tag to the end of the text": () => {
      const lines = [JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "visible " + "<think>" + "hidden forever" }] } })];
      const out = parseTranscript(lines);
      expect(out).toHaveLength(1);
      expect(out[0]!.text).toBe("visible");
    },
  }));

  it("an entry with reasoning only is kept, and says it has some", () => inTurn({
    "keeps a think-only assistant message with thinking": () => {
      const lines = [JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "<think>pure reasoning" + "</think>" }] } })];
      const out = parseTranscript(lines);
      expect(out).toHaveLength(1);
      expect(out[0]!.thinking).toBe("pure reasoning");
      expect(out[0]!.text).toBe("");
    },
    "keeps a think-only assistant message that has tools, with empty text": () => {
      const lines = [
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "<think>reasoning only" + "</think>" }, { type: "tool_use", id: "t2", name: "bash", input: {} }] },
        }),
      ];
      const out = parseTranscript(lines);
      expect(out).toHaveLength(1);
      expect(out[0]!.text).toBe("");
      expect(out[0]!.thinking).toBe("reasoning only");
      expect(out[0]!.tools![0]!.name).toBe("bash");
    },
    "sets hasThinking true when thinking present and false otherwise": () => {
      const withThink = parseTranscript([JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "<think>r" + "</think>visible" }] } })]);
      const without = parseTranscript([JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "visible" }] } })]);
      expect(withThink[0]!.hasThinking).toBe(true);
      expect(without[0]!.hasThinking).toBe(false);
    },
  }));

  it("native thinking is reasoning, never chat text; empty or redacted is skipped", () => inTurn({
    "keeps a native thinking block as reasoning, not chat text": () => {
      const lines = [
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "thinking", thinking: "One risk: …", signature: "sig" }, { type: "tool_use", id: "t1", name: "bash", input: {} }] },
        }),
      ];
      const out = parseTranscript(lines);
      expect(out).toHaveLength(1);
      expect(out[0]!.thinking).toBe("One risk: …");
      expect(out[0]!.hasThinking).toBe(true);
      expect(out[0]!.text).toBe("");
      expect(out[0]!.tools![0]!.name).toBe("bash");
    },
    "skips empty and redacted native thinking blocks": () => {
      const lines = [
        JSON.stringify({
          type: "assistant",
          message: {
            content: [
              { type: "thinking", thinking: "", signature: "sig" },
              { type: "redacted_thinking", data: "xx" },
              { type: "thinking", thinking: "real", signature: "sig2" },
            ],
          },
        }),
      ];
      const out = parseTranscript(lines);
      expect(out).toHaveLength(1);
      expect(out[0]!.thinking).toBe("real");
    },
    "does not treat native thinking content as text": () => {
      const lines = [
        JSON.stringify({ type: "assistant", message: { content: [{ type: "thinking", thinking: OPEN + "not a tag" }, { type: "text", text: "answer" }] } }),
      ];
      const out = parseTranscript(lines);
      expect(out[0]!.text).toBe("answer");
      expect(out[0]!.thinking).toBe(OPEN + "not a tag");
    },
  }));

  it("assigns id as the physical line index", () => {
    const lines = [
      JSON.stringify({ type: "user", message: { content: "first" } }),
      "not json",
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "second" }] } }),
    ];
    const out = parseTranscript(lines);
    expect(out).toHaveLength(2);
    expect(out[0]!.id).toBe(0);
    expect(out[1]!.id).toBe(2);
  });
});

  it("an away recap drops its reasoning, and goes when nothing else is left", () => inTurn({
    "parses an away_summary recap with reasoning tags": () => {
      const lines = [JSON.stringify({ type: "system", subtype: "away_summary", content: "<think>" + "drafting recap. " + "</think>" + "recap of session" })];
      const out = parseTranscript(lines);
      expect(out).toHaveLength(1);
      expect(out[0]!.role).toBe("system");
      expect(out[0]!.text).toBe("recap of session");
    },
    "drops an away_summary recap that is reasoning-only with unclosed tag": () => {
      const lines = [JSON.stringify({ type: "system", subtype: "away_summary", content: "<think>" + "cut off mid-recap" })];
      const out = parseTranscript(lines);
      expect(out).toHaveLength(0);
    },
  }));

// Build the reasoning-tag literals from char codes: parsing input should
// contain them, so the same mangling that reads transcripts can't touch it.
const OPEN = String.fromCharCode(60, 116, 104, 105, 110, 107, 62); // "think"
const CLOSE = String.fromCharCode(60, 47, 116, 104, 105, 110, 107, 62); // "think"

const summary = (content: string) =>
  JSON.stringify({ type: "system", subtype: "away_summary", content });

describe("parseTranscript think-tag handling", () => {
  it("think tags: closed, unclosed or early closed, only the visible text is kept", () => inTurn({
    "paired block is removed, surrounding text kept": () => {
      const entries = parseTranscript([
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: `before${OPEN}mid${CLOSE}after` }] },
        }),
      ]);
      expect(entries[0]!.text).toBe("beforeafter");
    },
    "away: unclosed block, recap after blank line, junk after next blank line": () => {
      const entries = parseTranscript([summary(`${OPEN}preamble\n\nOverall goal: done\n\nLet me draft: junk`)]);
      expect(entries[0]!.text).toBe("Overall goal: done");
    },
    "away: early closer with recap outside": () => {
      const entries = parseTranscript([summary(`${OPEN}instructions only, no blanks${CLOSE}Goal: fixed the bug`)]);
      expect(entries[0]!.text).toBe("Goal: fixed the bug");
    },
    "away: recap inside a closed block, junk outside": () => {
      const entries = parseTranscript([summary(`${OPEN}preamble\n\nOverall goal: shipped${CLOSE}Goal… **`)]);
      expect(entries[0]!.text).toBe("Overall goal: shipped");
    },
    "away: unclosed block with no resumption yields empty entry": () => {
      const entries = parseTranscript([summary(`${OPEN}thinking to the very end with no message`)]);
      expect(entries).toHaveLength(0);
    },
    "away: no think tags passes through": () => {
      const entries = parseTranscript([summary("plain recap text")]);
      expect(entries[0]!.text).toBe("plain recap text");
    },
  }));

  it("raw HTML in a message can neither leak, move the fold nor run a handler", () => inTurn({
    "assistant text renders markdown, syncs raw HTML inert": () => {
      const SCRIPT = String.fromCharCode(60, 115, 99, 114, 105, 112, 116, 62);
      const entries = parseTranscript([
        JSON.stringify({
          type: "assistant",
          message: {
            content: [{ type: "text", text: "### Heading\n\n`" + SCRIPT + "alert(1)" + String.fromCharCode(60, 47, 115, 99, 114, 105, 112, 116, 62) + "` " + SCRIPT + "alert(2)X" }],
          },
        }),
      ]);
      const html = entries[0]!.html!;
      expect(html).toContain("<h3");
      expect(html).toContain("<code");
      // code span keeps its content visible as text (single-escaped)
      expect(html).toContain("&lt;script&gt;alert(1)");
      // no double-escape and no live raw tag anywhere
      expect(html).not.toContain("&amp;lt;");
      expect(html.match(/<script/i)).toBeNull();
    },
    "sanitizer closes unclosed formatting elements: no leak across entries": () => {
      // Bun markdown emits an unclosed <code> for this input; `code` is a
      // formatting element, so without balance the parser re-opens it inside the
      // NEXT entry's markup (wrapping the pinned row's spans).
      const entries = parseTranscript([
        JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "broken backtick: `open" }] } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "next entry keeps its row clean" }] } }),
      ]);
      const html = entries[0]!.html!;
      const opens = (html.match(/<code[\s>]/g) || []).length;
      const closes = (html.match(/<\/code>/g) || []).length;
      expect(closes).toBe(opens);
      // the next entry's payload stays self-contained
      expect(entries[1]!.text).toBe("next entry keeps its row clean");
    },
    "source-quoted chrome tags cannot reparent the fold": () => {
      const SUMMARY = String.fromCharCode(60, 115, 117, 109, 109, 97, 114, 121, 62);
      const CLOSE_DETAILS = String.fromCharCode(60, 47, 100, 101, 116, 97, 105, 108, 115, 62);
      const entries = parseTranscript([
        JSON.stringify({
          type: "assistant",
          message: {
            content: [{ type: "text", text: `"<summary>CLICK TO SEE" + ` + SUMMARY + CLOSE_DETAILS }],
          },
        }),
      ]);
      const html = entries[0]!.html!;
      expect(html.match(/<summary/i)).toBeNull();
      expect(html.match(/<\/details/i)).toBeNull();
      expect(html).toContain("&lt;summary&gt;");
    },
    "event handler attributes are stripped from raw HTML": () => {
      const IMG = String.fromCharCode(60) + "img src=x onerror=" + String.fromCharCode(34) + "alert(1)" + String.fromCharCode(34) + String.fromCharCode(62);
      const entries = parseTranscript([
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "pic " + IMG }] },
        }),
      ]);
      const html = entries[0]!.html!;
      expect(html).not.toContain("onerror");
      expect(html).toContain("<img src=x");
    },
  }));
});

describe("parseTranscript message-id coalescing", () => {
  it("lines of one message are joined to complete a think block", () => inTurn({
    "joins text-only assistant lines sharing message.id to complete a think block": () => {
      const entries = parseTranscript([
        JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: `before${OPEN}first half` }] } }),
        JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: `second half${CLOSE}after` }] } }),
      ]);
      expect(entries).toHaveLength(1);
      expect(entries[0]!.id).toBe(0);
      expect(entries[0]!.thinking).toBe("first half\nsecond half");
      expect(entries[0]!.text).toBe("beforeafter");
    },
    "joins a native thinking block split across lines sharing message.id": () => {
      const entries = parseTranscript([
        JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "thinking", thinking: "", signature: "s" }] } }),
        JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "thinking", thinking: "first half", signature: "s" }] } }),
        JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "thinking", thinking: "second half", signature: "s" }] } }),
        JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "bash", input: {} }] } }),
      ]);
      expect(entries).toHaveLength(2);
      expect(entries[0]!.id).toBe(0);
      expect(entries[0]!.thinking).toBe("first half\nsecond half");
      expect(entries[1]!.tools![0]!.name).toBe("bash");
    },
  }));

  it("no joining across a tool call, a complete block or lines without an id", () => inTurn({
    "does not merge across a tool_use line and leaks no partial fragment": () => {
      const entries = parseTranscript([
        JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: `before${OPEN}partial` }] } }),
        JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "bash", input: {} }] } }),
        JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: `${CLOSE}after` }] } }),
      ]);
      expect(entries).toHaveLength(3);
      expect(entries[0]!.text).toBe("before");
      expect(entries[1]!.tools![0]!.name).toBe("bash");
      expect(entries[2]!.text).toBe("after");
      for (const e of entries) {
        expect(e.text).not.toContain(OPEN);
        expect(e.text).not.toContain(CLOSE);
      }
    },
    "keeps a complete single-line think block unchanged": () => {
      const entries = parseTranscript([
        JSON.stringify({ type: "assistant", message: { id: "m2", content: [{ type: "text", text: `${OPEN}reason${CLOSE}answer` }] } }),
      ]);
      expect(entries).toHaveLength(1);
      expect(entries[0]!.thinking).toBe("reason");
      expect(entries[0]!.text).toBe("answer");
    },
    "keeps per-line behavior when message.id is absent": () => {
      const entries = parseTranscript([
        JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `a${OPEN}x` }] } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `y${CLOSE}b` }] } }),
      ]);
      expect(entries).toHaveLength(2);
    },
  }));
});

describe("parseTranscript markdown fence handling", () => {
  const render = (text: string) =>
    parseTranscript([
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }),
    ])[0]!.html!;

  it("a markdown wrapper is unwrapped, with its nested fences kept", () => inTurn({
    "renders a nested html fence as its own code block inside a markdown wrapper": () => {
      const html = render(
        "```markdown\n" +
          "The pair that keeps getting flagged is:\n\n" +
          "```html\n" +
          'class="disabled:opacity-50 peer-placeholder-shown:opacity-50"\n' +
          "```\n" +
          "Tailwind accepts both.\n" +
          "```",
      );
      expect(html).toContain(
        '<pre><code class="language-html">class=&quot;disabled:opacity-50 peer-placeholder-shown:opacity-50&quot;\n</code></pre>',
      );
      expect(html).toContain("<p>The pair that keeps getting flagged is:</p>");
      expect(html).toContain("<p>Tailwind accepts both.</p>");
      expect(html).not.toContain("language-markdown");
      expect(html.match(/<pre>/g)).toHaveLength(1);
    },
    "unwraps an md alias too": () => {
      const html = render('```md\n```html\nclass="x"\n```\nkept\n```');
      expect(html).toContain('<pre><code class="language-html">class=&quot;x&quot;');
      expect(html).toContain("<p>kept</p>");
    },
    "unwraps a markdown wrapper whose nested fence has no closer": () => {
      const html = render('```markdown\n```html\nclass="x"\n```');
      expect(html).toContain('<pre><code class="language-html">class=&quot;x&quot;');
      expect(html).not.toContain("language-markdown");
      expect(html.match(/<pre>/g)).toHaveLength(1);
    },
    "unwraps a markdown wrapper around a bare nested fence": () => {
      const html = render('```markdown\n~~~\nclass="x"\n~~~\nkept\n```');
      expect(html).toContain("<pre><code>class=&quot;x&quot;");
      expect(html).toContain("<p>kept</p>");
      expect(html).not.toContain("language-markdown");
    },
  }));

  it("any other fence is rendered as it is", () => inTurn({
    "renders a simple fenced block with quoted attributes unchanged": () => {
      const html = render('```html\nclass="disabled:opacity-50 peer-placeholder-shown:opacity-50"\n```');
      expect(html).toBe(
        '<pre><code class="language-html">class=&quot;disabled:opacity-50 peer-placeholder-shown:opacity-50&quot;\n</code></pre>\n',
      );
    },
    "promotes a non-markdown fence past a longer nested fence": () => {
      const html = render('```text\n````html\nclass="x"\n````\nkept\n```');
      expect(html).toBe(
        '<pre><code class="language-text">````html\nclass=&quot;x&quot;\n````\nkept\n</code></pre>\n',
      );
    },
    "does not touch a non-markdown tilde fence containing backtick fences": () => {
      const html = render('~~~text\n```html\nclass="x"\n```\nkept\n~~~');
      expect(html).toBe(
        '<pre><code class="language-text">```html\nclass=&quot;x&quot;\n```\nkept\n</code></pre>\n',
      );
    },
  }));
});

describe("parseTranscript tool result handling", () => {
  it("truncates tool results larger than the display cap", () => {
    const big = "x".repeat(25_000);
    const entries = parseTranscript([
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "bash", input: {} }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: big }] } }),
    ]);
    const tool = entries[0]!.tools![0]!;
    expect(tool.result!.length).toBeLessThan(big.length);
    expect(tool.result).toContain("truncated for display");
  });

  it("a result has HTML only when it has text; bash stays a pre block", () => inTurn({
    "renders bash results as a pre block without markdown re-wrapping": () => {
      const entries = parseTranscript([
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "bash", input: {} }] } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "line1\nline2 **bold** <tag>" }] } }),
      ]);
      const tool = entries[0]!.tools![0]!;
      expect(tool.resultHtml).toContain("<pre class=\"whitespace-pre-wrap break-words\">line1\nline2 **bold** &lt;tag&gt;</pre>");
      expect(tool.resultHtml).not.toContain("<strong>");
      expect(tool.resultHtml).not.toContain("<p>");
    },
    "sets resultHtml for a non-empty tool result": () => {
      const entries = parseTranscript([
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "grep", input: {} }] } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "hello **world**" }] } }),
      ]);
      const tool = entries[0]!.tools![0]!;
      expect(tool.result).toBe("hello **world**");
      expect(tool.resultHtml).toBeDefined();
      expect(tool.resultHtml).toContain("<strong>");
    },
    "leaves resultHtml undefined for an empty tool result": () => {
      const entries = parseTranscript([
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "bash", input: {} }] } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "" }] } }),
      ]);
      const tool = entries[0]!.tools![0]!;
      expect(tool.resultHtml).toBeUndefined();
    },
  }));
});

describe("parseTranscript bash result handling", () => {
  it("a truncated bash result keeps its notice; the tool name is read in any case", () => inTurn({
    "renders a truncated bash result as a pre block including the truncation notice": () => {
      const big = "x".repeat(25_000);
      const entries = parseTranscript([
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "bash", input: {} }] } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: big }] } }),
      ]);
      const tool = entries[0]!.tools![0]!;
      expect(tool.resultHtml).toBeDefined();
      expect(tool.resultHtml).toContain('<pre class="whitespace-pre-wrap break-words">');
      expect(tool.resultHtml).toContain("truncated for display");
    },
    "treats tool name case-insensitively for bash": () => {
      const entries = parseTranscript([
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "out" }] } }),
      ]);
      const tool = entries[0]!.tools![0]!;
      expect(tool.resultHtml).toContain('<pre class="whitespace-pre-wrap break-words">out</pre>');
    },
  }));
});

describe("parseTranscript tool id capture", () => {

  it("the tool id is kept with its result, and absent when there is none", () => inTurn({
    "leaves id undefined when tool_use has no id": () => {
      const lines = [JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "bash", input: {} }] } })];
      const out = parseTranscript(lines);
      expect(out[0]!.tools![0]!.id).toBeUndefined();
    },
    "carries id through to the tool after result attachment": () => {
      const lines = [
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t9", name: "bash", input: { cmd: "ls" } }] } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t9", content: "ok" }] } }),
      ];
      const out = parseTranscript(lines);
      const tool = out.find((e) => e.role === "assistant")!.tools![0]!;
      expect(tool.id).toBe("t9");
      expect(tool.result).toBe("ok");
    },
  }));
});

describe("parseTranscript promptHistoryOnly entries", () => {
  const promptOnly = JSON.stringify({
    type: "user",
    message: { role: "user", content: "test hi James" },
    origin: { kind: "human" },
    turnOrigin: "human",
    promptHistoryOnly: true,
  });
  const peerEntry = JSON.stringify({
    type: "user",
    message: { role: "user", content: "test hi James" },
    origin: { kind: "peer", verifiedPeerPid: 1234 },
  });

  it("promptHistoryOnly entries are skipped, and only those", () => inTurn({
    "skips promptHistoryOnly user entries instead of rendering them twice": () => {
      const out = parseTranscript([peerEntry, promptOnly]);
      const users = out.filter((e) => e.role === "user");
      expect(users.length).toBe(1);
    },
    "keeps user entries without the marker": () => {
      const out = parseTranscript([peerEntry]);
      expect(out.filter((e) => e.role === "user").length).toBe(1);
    },
    "does not swallow neighbouring entries when skipping": () => {
      const out = parseTranscript([promptOnly, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "ok" }] } })]);
      expect(out.map((e) => e.role)).toEqual(["assistant"]);
    },
  }));
});

describe("parseTranscript aborted steps", () => {
  const row = (message: Record<string, unknown>) => JSON.stringify({ type: "assistant", message });

  it("only a partial answer is marked truncated", () => inTurn({
    "marks a partial answer as truncated (stop_reason null, 0 output tokens)": () => {
      // Exactly what an aborted step looks like on disk.
      const out = parseTranscript([
        row({ role: "assistant", content: [{ type: "text", text: "1. **Ancient ciphers** Crypto" }], stop_reason: null, usage: { output_tokens: 0 } }),
      ]);
      expect(out).toHaveLength(1);
      expect(out[0]!.truncated).toBe(true);
    },
    "does not mark a finished answer": () => {
      const out = parseTranscript([
        row({ role: "assistant", content: [{ type: "text", text: "done" }], stop_reason: "end_turn", usage: { output_tokens: 42 } }),
      ]);
      expect(out[0]!.truncated).toBeUndefined();
    },
    "one of the two signs alone is not enough": () => {
      const text = [{ type: "text", text: "partial?" }];
      const out = parseTranscript([
        row({ id: "a", role: "assistant", content: text, stop_reason: "end_turn", usage: { output_tokens: 0 } }),
        row({ id: "b", role: "assistant", content: text, stop_reason: null, usage: { output_tokens: 7 } }),
      ]);
      expect(out.map((e) => e.truncated)).toEqual([undefined, undefined]);
    },
    "does not mark a normal tool-call row": () => {
      const out = parseTranscript([
        row({ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }], stop_reason: "tool_use", usage: { output_tokens: 200 } }),
      ]);
      expect(out).toHaveLength(1);
      expect(out[0]!.truncated).toBeUndefined();
    },
  }));
});

describe("parseTranscript: prompts absorbed mid-turn (queued_command)", () => {
  const J = (o: unknown) => JSON.stringify(o);
  const PROMPT = "可以順便查查看，為什麼我傳給你的對話，在 running 的時候，最後都沒顯示在 web 的 message window?";
  const toolUse = J({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } });
  const toolResult = J({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } });
  const enqueue = J({ type: "queue-operation", operation: "enqueue", content: PROMPT });
  const remove = J({ type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", content: PROMPT, commandUuid: "c1", deliveryId: "d1" });
  const queued = (prompt: unknown, origin: unknown, ids: { src?: string; dlv?: string } = { src: "c1", dlv: "d1" }) =>
    J({
      type: "attachment",
      uuid: "u-att",
      timestamp: "2026-12-25T08:59:43.361Z",
      attachment: { type: "queued_command", prompt, source_uuid: ids.src, delivery_id: ids.dlv, commandMode: "prompt", origin, humanTurn: true },
      rendered: [{ content: "<system-reminder>\nThe user sent a new message while you were working:\n" + PROMPT + "\n</system-reminder>" }],
      renderedRole: "system",
    });
  const reply = J({ type: "assistant", message: { id: "m2", content: [{ type: "text", text: "Looking into it." }] } });

  it("an absorbed prompt becomes a user entry where it landed, and a queue record alone does not", () => inTurn({
    "a human message becomes a user entry where it landed, between the tool calls": () => {
      const out = parseTranscript([toolUse, enqueue, toolResult, remove, queued(PROMPT, { kind: "human" }), reply]);
      expect(out.map((e) => [e.role, e.text])).toEqual([
        ["assistant", ""],
        ["user", PROMPT],
        ["assistant", "Looking into it."],
      ]);
      // Physical line id, like every entry: the optimistic send reconciles on it.
      expect(out[1]!.id).toBe(4);
      // The system-reminder wrapper is never shown.
      expect(out[1]!.text).not.toContain("system-reminder");
    },
    "queue-operations alone produce nothing": () => {
      expect(parseTranscript([enqueue, remove])).toEqual([]);
    },
    "text blocks of an array prompt; other attachment types and non-prompt modes are ignored": () => {
      const blocks = queued([{ type: "text", text: "see this" }, { type: "image", source: {} }], { kind: "human" });
      const bash = J({ type: "attachment", attachment: { type: "queued_command", prompt: "ls", commandMode: "bash", source_uuid: "c9" } });
      const other = J({ type: "attachment", attachment: { type: "todo_reminder", content: [] } });
      const sidechain = J({ ...JSON.parse(queued("for a subagent", { kind: "human" }, { src: "c8", dlv: "d8" })), isSidechain: true });
      expect(parseTranscript([blocks, bash, other, sidechain]).map((e) => e.text)).toEqual(["see this"]);
    },
  }));

  it("a peer message is labelled by its sender, envelope removed", () => {
    const body = '<cross-session-message from="uds:/tmp/x.sock" from-name="po">\nSARAH → JAMES: next task\n</cross-session-message>\n\nThis came from another Claude session — not typed by your user.';
    const out = parseTranscript([queued(body, { kind: "peer", msg_id: "p1" }, { src: "c2", dlv: "d2" })]);
    expect(out).toEqual([{ role: "user", text: "SARAH → JAMES: next task", html: undefined, sender: { kind: "peer", name: "po" }, id: 0 }]);
  });

  it("the same delivery recorded twice shows once; distinct messages with equal text both show", () => {
    const again = J({ type: "user", origin: { kind: "peer", msg_id: "p1" }, isMeta: true, message: { content: "yes" } });
    const out = parseTranscript([
      queued("yes", { kind: "peer", msg_id: "p1" }, { src: "c3", dlv: "d3" }),
      queued("yes", { kind: "human" }, { src: "c3", dlv: "d3" }), // replayed attachment
      again, // the same peer message, delivered as an entry too
      queued("yes", { kind: "human" }, { src: "c4", dlv: "d4" }), // a new message
    ]);
    expect(out.map((e) => [e.text, e.id])).toEqual([
      ["yes", 0],
      ["yes", 3],
    ]);
    // The delivery id alone is enough to know it again.
    const byDelivery = queued("again", { kind: "human" }, { dlv: "d5" });
    expect(parseTranscript([byDelivery, byDelivery])).toHaveLength(1);
  });
});

describe("parseTranscript: commands and shell lines read as typed", () => {
  const J = (o: unknown) => JSON.stringify(o);
  const user = (content: string, extra: object = {}) => J({ type: "user", message: { role: "user", content }, ...extra });
  it("shows /clear and !pwd as You, skips the caveat, and keeps every id", () => {
    const out = parseTranscript([
      user("<local-command-caveat>for the model</local-command-caveat>", { isMeta: true }),
      user("<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>"),
      user("<bash-input>pwd</bash-input>"),
      user("what is <command-name>/clear</command-name>?", { origin: { kind: "human" } }),
    ]);
    expect(out).toEqual([
      { role: "user", text: "/clear", command: true, sender: { kind: "human" }, id: 1 },
      { role: "user", text: "!pwd", sender: { kind: "human" }, id: 2 },
      { role: "user", text: "what is <command-name>/clear</command-name>?", html: undefined, sender: { kind: "human" }, id: 3 },
    ]);
  });
});
