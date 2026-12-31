import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, writeFileSync, appendFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askedQuestion, clearAskedQuestionCache, dismissAskedQuestion, finalReplyText, readAskedQuestion } from "../asks-user";
import { classifyWaiting, needsYou, waitingSummary } from "../waiting-text";
import { filterSessions, needsYouCount, hydrateCurrentPeer, statusDetail } from "../../../web/my/session/[name]/project-sessions";
import { named } from "../../__tests__/named-cases";

const FENCE = "```";

describe("askedQuestion: flags a reply that ends by asking the user", () => {
  it("a final question or a decisions list at the end", async () => {
    await named("(a) a final paragraph that is a question", async () => {
      const reply = "I added the session-info command and its tests.\n\nWhich commands come after session-info?";
      expect(askedQuestion(reply)).toBe("Which commands come after session-info?");
    });
    await named("(b) a numbered 'Your decisions' list of questions at the end", async () => {
      const reply = [
        "Here is the plan.",
        "",
        "## Your decisions",
        "1. Should the strip show the question text?",
        "2. Keep the CLI column as is?",
      ].join("\n");
      expect(askedQuestion(reply)).toBe("Keep the CLI column as is?");
    });
    await named("(b) a decisions heading whose items carry no question mark", async () => {
      const reply = ["Done with the draft.", "", "**Your decisions:**", "1. Ship it today — yes or no", "2. Name for the flag"].join("\n");
      expect(askedQuestion(reply)).toBe("Your decisions");
    });
    await named("only the last sentence of the final line, sign-off ignored, markup trimmed", async () => {
      const reply = "GOAL: x | STATUS: y\n\nAll green. **Want me to open the PR?**\n\n🔧 Template Used: none\n\n- 🔮 JAMES";
      expect(askedQuestion(reply)).toBe("Want me to open the PR?");
    });
  });
});

describe("askedQuestion: the detail is the whole question sentence", () => {
  it("keeps the text before a colon and drops a question label", async () => {
    await named("keeps the text before a ': ' inside the question", async () => {
      expect(askedQuestion("Done. Next step: run the tests or open the PR?")).toBe("Next step: run the tests or open the PR?");
    });
    await named("drops a leading 'Question:' / 'Q:' label", async () => {
      expect(askedQuestion("Built.\n\nQuestion: ship it today?")).toBe("ship it today?");
      expect(askedQuestion("Built.\n\n**Q:** ship it today?")).toBe("ship it today?");
      expect(askedQuestion("Built. Question: ship it today?")).toBe("ship it today?");
    });
  });
});

describe("askedQuestion: a full-width '？' counts exactly like '?'", () => {
  it("flags at the end of the reply only, never mid-text or in code", () => {
    const cases: Record<string, { reply: string; asked: string | null }> = {
      "last line": { reply: "完成。\n\n要我開始嗎？", asked: "要我開始嗎?" },
      "last line before a sign-off": { reply: "完成。\n\n要我開始嗎？\n\n- 🕷️ SARAH", asked: "要我開始嗎?" },
      "mid-text, plain last line": { reply: "為什麼失敗？快取沒有更新。\n\n已修正。", asked: null },
      "inline code only": { reply: "完成。\n\n標籤是 `要我開始嗎？`", asked: null },
      "code fence only": { reply: `完成。\n\n${FENCE}\n要我開始嗎？\n${FENCE}`, asked: null },
    };
    const actual = Object.fromEntries(Object.entries(cases).map(([name, c]) => [name, askedQuestion(c.reply)]));
    const expected = Object.fromEntries(Object.entries(cases).map(([name, c]) => [name, c.asked]));
    expect(actual).toEqual(expected);
  });
});

describe("askedQuestion: an 'Action needed' section at the end", () => {
  it("a list under an 'Action needed' heading at the end", async () => {
    await named("**Action needed from you:** with a list", async () => {
      const reply = "B5b is done; all green.\n\n**Action needed from you:**\n- Restart the localhost:3000 servers";
      expect(askedQuestion(reply)).toBe("Action needed from you");
    });
    await named("a heading that starts with an emoji: ❗ Action needed:", async () => {
      const reply = "Built and tested.\n\n**❗ Action needed:**\n- Restart the localhost:3000 servers\n\n- 🔮 JAMES";
      expect(askedQuestion(reply)).toBe("Action needed");
      expect(askedQuestion("Built.\n\n## ❗ Action needed from you\n- Restart the servers")).toBe("Action needed from you");
      // A bare "Label:" line is prose, not a heading.
      expect(askedQuestion("Built.\n\n❗ Action needed:\n- Restart the servers")).toBeNull();
      expect(askedQuestion("Built.\n\n**❗ Action needed:**\n- Restart the servers")).toBe("Action needed");
    });
    await named("a short lowercase list item is content, not a sign-off; a name sign-off still is", async () => {
      expect(askedQuestion("Built.\n\n## Action needed\n- Restart the servers\n\n- 🔮 JAMES")).toBe("Action needed");
      expect(askedQuestion("Built.\n\n## Action needed\n- Restart the servers\n\n— Sarah Lee")).toBe("Action needed");
    });
    await named("## Actions required with a list", async () => {
      expect(askedQuestion("Deploy prepared.\n\n## Actions required\n1. Approve the DNS change\n2. Rotate the key")).toBe(
        "Actions required",
      );
    });
  });

  it("not an earlier section, a 'no action needed' or a status table", async () => {
    await named("not when 'Action needed' is the first heading and a later non-ask heading ends the reply with a status table", async () => {
      const reply = [
        "## Action needed",
        "- Restart the localhost:3000 servers",
        "",
        "## Status",
        "| Task | Owner | State |",
        "|---|---|---|",
        "| B4b | JAMES | ❗ needed |",
        "| B4c | PETER | in progress |",
      ].join("\n");
      expect(askedQuestion(reply)).toBeNull();
    });
    await named("not for 'no action needed.' as a plain closing sentence, nor a 'No action needed' heading", async () => {
      expect(askedQuestion("All tests pass.\n\n## Summary\n- built\n- tested\n\nno action needed.")).toBeNull();
      expect(askedQuestion("All tests pass.\n\n## No action needed\n- built\n- tested")).toBeNull();
      expect(askedQuestion("All tests pass.\n\n**No actions required:**\n- built")).toBeNull();
    });
    await named("not for a table row holding '❗ needed'", async () => {
      expect(askedQuestion("Status:\n\n| Task | State |\n|---|---|\n| restart | ❗ needed |")).toBeNull();
    });
  });
});

describe("askedQuestion: a last paragraph that opens with a bold 'needed from you' label", () => {
  const RESTART = "restart the web server, then tell me \"restarted\".";
  const check = (cases: Record<string, { reply: string; asked: string | null }>) => {
    const actual = Object.fromEntries(Object.entries(cases).map(([name, c]) => [name, askedQuestion(c.reply)]));
    const expected = Object.fromEntries(Object.entries(cases).map(([name, c]) => [name, c.asked]));
    expect(actual).toEqual(expected);
  };

  it("flags, with the label's text as the detail", () => {
    check({
      "the reported reply": {
        reply: "3. **Next hour:** the browser check.\n\n**Needed from the user:** press `Ctrl+C` in the terminal, run `bun server.ts`, then tell me \"restarted\".\n\n- 🕷️ SARAH",
        asked: "press Ctrl+C in the terminal, run bun server.ts, then tell me \"restarted\".",
      },
      "from you, no sign-off": { reply: `Done.\n\n**Still needed from you:** ${RESTART}`, asked: RESTART },
      "colon outside the bold": { reply: `Done.\n\n**Needed from you**: ${RESTART}`, asked: RESTART },
      "action needed": { reply: `Done.\n\n**Action needed:** ${RESTART}`, asked: RESTART },
      "❗ actions required": { reply: `Done.\n\n**❗ Actions required:** ${RESTART}`, asked: RESTART },
      "bold words in the text": { reply: "Done.\n\n**Needed from you:** restart **both** servers.", asked: "restart both servers." },
      "a list directly after the label line": { reply: "Done.\n\n**Needed from you:** two things\n- restart the server\n- approve the plan", asked: "two things" },
      "directly under a heading": { reply: `## Status\n**Needed from you:** ${RESTART}`, asked: RESTART },
      "a 'from the user' heading over a list": { reply: "Done.\n\n**Needed from the user:**\n- restart the server", asked: "Needed from the user" },
    });
  });

  it("does not flag when nothing is asked, or the label is not the reply's ending", () => {
    check({
      "nothing right now": { reply: "Done.\n\n**Still needed from you:** nothing right now.\n\n- 🕷️ SARAH", asked: null },
      "nothing until": { reply: "Done.\n\n**Needed from the user:** nothing until I say so.", asked: null },
      none: { reply: "Done.\n\n**Needed from you:** None.", asked: null },
      "bold nothing": { reply: "Done.\n\n**Needed from you:** **nothing** yet.", asked: null },
      "text says no action": { reply: "Done.\n\n**Action needed:** no action.", asked: null },
      "label says no action": { reply: "Done.\n\n**No action needed:** the server restarts itself.", asked: null },
      "label says no further action": { reply: "Done.\n\n**No further action needed:** the server restarts itself.", asked: null },
      "label says nothing": { reply: "Done.\n\n**Nothing needed from you:** the server restarts itself.", asked: null },
      "an earlier paragraph": { reply: `**Needed from you:** ${RESTART}\n\nAll tests pass.`, asked: null },
      "a heading follows": { reply: `**Needed from you:** ${RESTART}\n## Status\nAll tests pass.`, asked: null },
      "a code fence": { reply: `The template ends with:\n\n${FENCE}\n**Needed from you:** restart it\n${FENCE}`, asked: null },
      "inline code": { reply: "The template ends with:\n\n`**Needed from you:** restart it`", asked: null },
      "a blockquote": { reply: "The reply ended with:\n\n> **Needed from you:** restart it", asked: null },
      "quote marks": { reply: "The reply ended with:\n\n\"**Needed from you:** restart it\"", asked: null },
      "a plain sentence": { reply: "Done.\n\nThe restart needed from you is on the list.", asked: null },
      "a label without bold": { reply: `Done.\n\nNeeded from you: ${RESTART}`, asked: null },
      "another label": { reply: "Done.\n\n**Next:** the restart needed from you comes later.", asked: null },
    });
  });
});

describe("askedQuestion: leaves other replies alone", () => {
  it("a ? that is not the reply's closing question", async () => {
    await named("(c) a ? only inside a code block", async () => {
      const reply = `Fixed the regex:\n\n${FENCE}ts\nconst re = /a?b/;\nconst ok = x ? 1 : 2?\n${FENCE}`;
      expect(askedQuestion(reply)).toBeNull();
    });
    await named("(c) a ? only inside inline code or a quote", async () => {
      expect(askedQuestion("The flag is `--recent?`")).toBeNull();
      expect(askedQuestion('The user asked "why?"')).toBeNull();
      expect(askedQuestion("> Is this right?")).toBeNull();
    });
    await named("(d) a reply ending in a statement", async () => {
      expect(askedQuestion("Did it work? Yes: all 40 tests pass.\n\nThe change is in place.")).toBeNull();
    });
    await named("(e) a URL with a ? query", async () => {
      expect(askedQuestion("Docs are at https://example.com/search?q=needs-you")).toBeNull();
      expect(askedQuestion("See https://example.com/a?")).toBeNull();
    });
    await named("a rhetorical question mid-text", async () => {
      const reply = "Why did it fail? The cache key ignored size.\n\nFixed and verified.";
      expect(askedQuestion(reply)).toBeNull();
    });
    await named("a non-decision heading at the end", async () => {
      expect(askedQuestion("Done.\n\n## Next steps\n1. Rebuild dist\n2. Run tests")).toBeNull();
      expect(askedQuestion("Why did it fail? A stale cache.\n\n## Next steps\n1. Rebuild dist\n2. Run tests")).toBeNull();
    });
    await named("a confirmation sentence ending in a colon, followed by bullets and a sign-off", async () => {
      const reply = "The PO's decision matches what I left in place:\n- `needsYouCount` and the terminal-link helpers stay in `project-sessions.ts`.\n- `permission-prompt.ts` stays where it is.\n\n- 🔮 JAMES";
      expect(askedQuestion(reply)).toBeNull();
      expect(askedQuestion("The decision is yours:\n- keep the helper\n- skip the move")).toBeNull();
    });
    await named("empty input", async () => {
      expect(askedQuestion("")).toBeNull();
      expect(askedQuestion(null)).toBeNull();
    });
  });

  it("inline code keeps its words in the question", () => {
    expect(askedQuestion("Should I add it to `writeTriggerFile` now?")).toBe("Should I add it to writeTriggerFile now?");
  });
});

describe("askedQuestion: a generic 'what next' offer is not a question for the user", () => {
  const OFFERS = [
    "What would you like to work on next?",
    "What do you want to work on?",
    "What do you want to work on next?",
    "What should I work on next?",
    "What's next?",
    "What’s next?",
    "Anything else?",
    "Anything else you'd like me to do?",
    "How can I help?",
    "What can I do for you?",
    "Let me know what you'd like next.",
    // Idle "what next" offers naming a task, with or without a time tail.
    "What are we building or fixing today?",
    "What are we building today?",
    "What are we building?",
    "What are we working on today?",
    "What are we working on?",
    "What are we fixing today?",
    "What are we tackling next?",
    "What are we doing today?",
    "What are we starting with?",
    "What shall we work on?",
    "What shall we work on today?",
    "What should we build today?",
    "What should we tackle?",
    "What should we start with today?",
    "What should I build today?",
    "What would you like to build today?",
    "What would you like to fix?",
    "What do you want to tackle today?",
    "Where should we start?",
    "Where should we start today?",
    "What's on your mind today?",
    "What’s on your mind?",
  ];

  it("as the last line, alone, after a sign-off, and after a template footer", () => {
    for (const offer of OFFERS) {
      expect(askedQuestion(`All green.\n\n${offer}`)).toBeNull();
      expect(askedQuestion(`All green.\n\n**${offer}**\n\n- 🔮 JAMES`)).toBeNull();
      expect(askedQuestion(`All green.\n\n${offer}\n\n🔧 Template Used: Direct Analysis (no template)\n\n- 🔮 JAMES`)).toBeNull();
      // "!" and no trailing punctuation are still the same offer (the ones that end with "?").
      expect(askedQuestion(`All green.\n\n${offer.replace(/\?$/, "!")}`)).toBeNull();
      expect(askedQuestion(`All green.\n\n${offer.replace(/\?$/, "")}`)).toBeNull();
      // Curly apostrophes and a preceding line of ordinary text.
      expect(askedQuestion(`All green.\n\n${offer.replace(/'/g, "’")}`)).toBeNull();
    }
  });

  it("a real question that only contains those words still flags", () => {
    expect(askedQuestion("All green.\n\nDo you want me to run the full test suite now?")).toBe(
      "Do you want me to run the full test suite now?",
    );
    expect(askedQuestion("All green.\n\nWhich file should I work on next: a.ts or b.ts?")).toBe(
      "Which file should I work on next: a.ts or b.ts?",
    );
    expect(askedQuestion("Done.\n\nShould I ship it? Anything else?")).toBe("Anything else?");
    expect(askedQuestion("Done.\n\nShould I ship it? What are we building today?")).toBe(
      "What are we building today?",
    );
    expect(askedQuestion("Done.\n\nWhat are we fixing in auth.ts: the token or the cookie?")).toBe(
      "What are we fixing in auth.ts: the token or the cookie?",
    );
    expect(askedQuestion("Done.\n\nShould we deploy to staging today?")).toBe("Should we deploy to staging today?");
  });

  it("an 'Action needed' section before the offer still flags, with its heading as the detail", () => {
    const reply = [
      "Built and tested.",
      "",
      "**Action needed from you:**",
      "- Restart the localhost:3000 servers",
      "",
      "What would you like to work on next?",
      "",
      "- 🔮 JAMES",
    ].join("\n");
    expect(askedQuestion(reply)).toBe("Action needed from you");
  });

  it("proof: JAMES's real reply that ended 'What would you like to work on next?'", () => {
    const reply = [
      "GOAL: Check that types and tests pass | STATUS: Done, nothing needed fixing",
      "",
      "Types and tests both pass, so I didn't change anything.",
      "",
      "| Check | Result |",
      "|---|---|",
      "| `bun build:types` (`tsc -p ./`) | ✅ No errors |",
      "| `bun test --bail` | ✅ 6991 pass, 0 fail, 23,432 assertions, 553 files, 163s |",
      "| Hidden errors (`Unhandled error`, `ReferenceError`) | ✅ None |",
      "",
      'The log does contain lines like "talk exploded", "store down" and "disk gone". Those are failures the scheduler unit tests trigger on purpose, not real errors.',
      "",
      "The full log is at /private/tmp/claude-501/s/614602207761/scratchpad/test.log.",
      "",
      "What would you like to work on next?",
      "",
      "🔧 Template Used: Direct Analysis (no template)",
      "",
      "- 🔮 JAMES",
    ].join("\n");
    expect(askedQuestion(reply)).toBeNull();
  });
});

const line = (o: unknown) => JSON.stringify(o);
const assistantText = (text: string) => line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const userPrompt = (text: string) => line({ type: "user", message: { role: "user", content: text } });

describe("finalReplyText", () => {
  it("is the last assistant text, only while it is the newest message", async () => {
    await named("is the last assistant text when the turn ended on it", async () => {
      const jsonl = [userPrompt("hi"), line({ type: "assistant", message: { content: [{ type: "thinking", thinking: "" }] } }), assistantText("Which one?"), line({ type: "last-prompt", lastPrompt: "hi" })].join("\n");
      expect(finalReplyText(jsonl)).toBe("Which one?");
    });
    await named("is null once a new prompt (typed or from a peer) follows the reply", async () => {
      expect(finalReplyText([assistantText("Which one?"), userPrompt("the first")].join("\n"))).toBeNull();
    });
    await named("skips meta and sidechain entries, and a cut first line", async () => {
      const jsonl = ['tail of a cut line"}', assistantText("Which one?"), line({ type: "user", isMeta: true, message: { content: "<local-command-stdout/>" } }), line({ type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "sub" }] } })].join("\n");
      expect(finalReplyText(jsonl)).toBe("Which one?");
    });
    await named("is null when the newest message is a tool call", async () => {
      expect(finalReplyText(line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: "Bash", input: {} }] } }))).toBeNull();
    });
  });
});

describe("readAskedQuestion: tail read cached by mtime and size", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "asks-user-")));
  const file = join(dir, "t.jsonl");
  beforeEach(() => clearAskedQuestionCache());
  afterAll(() => clearAskedQuestionCache());

  it("reads the question, then clears when a prompt is appended", async () => {
    writeFileSync(file, userPrompt("go") + "\n" + assistantText("Done.\n\nShip it now?") + "\n");
    expect(await readAskedQuestion(file)).toBe("Ship it now?");
    appendFileSync(file, userPrompt("yes") + "\n");
    expect(await readAskedQuestion(file)).toBeNull();
  });

  it("reuses the cached answer while mtime and size are unchanged", async () => {
    writeFileSync(file, assistantText("Ship it now?") + "\n");
    const t = new Date("2026-01-01T00:00:00Z");
    utimesSync(file, t, t);
    expect(await readAskedQuestion(file)).toBe("Ship it now?");
    // Same size and mtime, different text: the cache answers without reading.
    writeFileSync(file, assistantText("Ship it now!") + "\n");
    utimesSync(file, t, t);
    expect(await readAskedQuestion(file)).toBe("Ship it now?");
  });

  it("reads again after a failed read, though the file did not change", async () => {
    const locked = join(dir, "locked.jsonl");
    writeFileSync(locked, assistantText("Ship it now?") + "\n");
    chmodSync(locked, 0o000);
    expect(await readAskedQuestion(locked)).toBeNull();
    chmodSync(locked, 0o600);
    expect(await readAskedQuestion(locked)).toBe("Ship it now?");
  });

  it("is null for a missing path", async () => {
    expect(await readAskedQuestion(join(dir, "missing.jsonl"))).toBeNull();
    expect(await readAskedQuestion(undefined)).toBeNull();
  });
});

describe("dismissAskedQuestion: no reply needed", () => {
  const reply = (uuid: string) =>
    line({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text: "Ship it now?" }] } }) + "\n";

  it("clears that one reply's question only: the same words in a later reply flag again", async () => {
    const file = join(realpathSync(mkdtempSync(join(tmpdir(), "dismiss-"))), "t.jsonl");
    writeFileSync(file, reply("dismiss-1"));
    expect(await readAskedQuestion(file)).toBe("Ship it now?");
    expect(await dismissAskedQuestion(file)).toBe("Ship it now?");
    expect(await readAskedQuestion(file)).toBeNull();
    clearAskedQuestionCache();
    expect(await readAskedQuestion(file)).toBeNull();
    expect(await dismissAskedQuestion(file)).toBeNull();
    appendFileSync(file, userPrompt("go on") + "\n" + reply("dismiss-2"));
    expect(await readAskedQuestion(file)).toBe("Ship it now?");
  });
});

describe("question vs waiting", () => {
  it("an idle session's question needs the user; a busy one's or a real prompt is not a question", async () => {
    await named("a waiting permission prompt still classifies as permission", async () => {
      const w = classifyWaiting({ status: "waiting", waitingFor: "permission prompt", asksUser: "Which one?" });
      expect(w.kind).toBe("permission");
    });
    await named("an idle session that asked is a question that needs you", async () => {
      const w = classifyWaiting({ status: "idle", asksUser: "Which commands come after session-info?" });
      expect(w.kind).toBe("question");
      expect(w.label).toBe("Asked you a question");
      expect(needsYou({ status: "idle", asksUser: "Which commands come after session-info?" })).toBe(true);
      expect(waitingSummary(w)).toBe("Asked you a question · Which commands come after session-info?");
    });
    await named("a question whose text reads like a permission prompt is still a question", async () => {
      const w = classifyWaiting({ status: "idle", waitingFor: "permission prompt", asksUser: "permission prompt" });
      expect(w.kind).toBe("question");
    });
    await named("a busy session's stale question does not count", async () => {
      expect(classifyWaiting({ status: "busy", asksUser: "Which one?" }).kind).toBe("other");
      expect(needsYou({ status: "busy", asksUser: "Which one?" })).toBe(false);
    });
  });

  it("needsYou, the count and the needs tab include question sessions; status stays idle", () => {
    const list = [
      { name: "a", status: "idle", asksUser: "Which one?" },
      { name: "b", status: "idle", asksUser: null },
      { name: "c", status: "waiting", waitingFor: "permission prompt" },
      { name: "d", status: "busy" },
    ];
    expect(needsYouCount(list)).toBe(2);
    expect(filterSessions(list, "needs", "").map((s) => s.name)).toEqual(["a", "c"]);
    expect(statusDetail(list[0]!)).toBe("Needs you: Asked you a question · Which one?");
    expect(list[0]!.status).toBe("idle");
  });

  it("the current chip drops the question once its live status moves on", () => {
    const peers = [{ sessionId: "s1", status: "idle", asksUser: "Which one?" }];
    expect(hydrateCurrentPeer(peers, { sessionId: "s1", status: "idle", online: true })).toBe(peers);
    const next = hydrateCurrentPeer(peers, { sessionId: "s1", status: "busy", online: true })!;
    expect(next[0]!.asksUser).toBeUndefined();
    expect(needsYou(next[0]!)).toBe(false);
  });
});
