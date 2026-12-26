import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, realpathSync, writeFileSync, appendFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askedQuestion, clearAskedQuestionCache, finalReplyText, readAskedQuestion } from "../asks-user";
import { classifyWaiting, needsYou, waitingSummary } from "../waiting-text";
import { filterSessions, needsYouCount, hydrateCurrentPeer, statusDetail } from "../../web/my/session/[name]/project-sessions";

const FENCE = "```";

describe("askedQuestion: flags a reply that ends by asking the user", () => {
  it("(a) a final paragraph that is a question", () => {
    const reply = "I added the session-info command and its tests.\n\nWhich commands come after session-info?";
    expect(askedQuestion(reply)).toBe("Which commands come after session-info?");
  });

  it("(b) a numbered 'Your decisions' list of questions at the end", () => {
    const reply = [
      "Here is the plan.",
      "",
      "## Your decisions",
      "1. Should the strip show the question text?",
      "2. Keep the CLI column as is?",
    ].join("\n");
    expect(askedQuestion(reply)).toBe("Keep the CLI column as is?");
  });

  it("(b) a decisions heading whose items carry no question mark", () => {
    const reply = ["Done with the draft.", "", "**Your decisions:**", "1. Ship it today — yes or no", "2. Name for the flag"].join("\n");
    expect(askedQuestion(reply)).toBe("Your decisions");
  });

  it("only the last sentence of the final line, sign-off ignored, markup trimmed", () => {
    const reply = "GOAL: x | STATUS: y\n\nAll green. **Want me to open the PR?**\n\n🔧 Template Used: none\n\n- 🔮 JAMES";
    expect(askedQuestion(reply)).toBe("Want me to open the PR?");
  });
});

describe("askedQuestion: the detail is the whole question sentence", () => {
  it("keeps the text before a ': ' inside the question", () => {
    expect(askedQuestion("Done. Next step: run the tests or open the PR?")).toBe("Next step: run the tests or open the PR?");
  });

  it("drops a leading 'Question:' / 'Q:' label", () => {
    expect(askedQuestion("Built.\n\nQuestion: ship it today?")).toBe("ship it today?");
    expect(askedQuestion("Built.\n\n**Q:** ship it today?")).toBe("ship it today?");
    expect(askedQuestion("Built. Question: ship it today?")).toBe("ship it today?");
  });
});

describe("askedQuestion: an 'Action needed' section at the end", () => {
  it("**Action needed from you:** with a list", () => {
    const reply = "B5b is done; all green.\n\n**Action needed from you:**\n- Restart the localhost:3000 servers";
    expect(askedQuestion(reply)).toBe("Action needed from you");
  });

  it("a heading that starts with an emoji: ❗ Action needed:", () => {
    const reply = "Built and tested.\n\n❗ Action needed:\n- Restart the localhost:3000 servers\n\n- 🔮 JAMES";
    expect(askedQuestion(reply)).toBe("Action needed");
    expect(askedQuestion("Built.\n\n❗ Action needed from you:\n- Restart the servers")).toBe("Action needed from you");
    expect(askedQuestion("Built.\n\n**❗ Action needed:**\n- Restart the servers")).toBe("Action needed");
  });

  it("a short lowercase list item is content, not a sign-off; a name sign-off still is", () => {
    expect(askedQuestion("Built.\n\n## Action needed\n- Restart the servers\n\n- 🔮 JAMES")).toBe("Action needed");
    expect(askedQuestion("Built.\n\n## Action needed\n- Restart the servers\n\n— Sarah Lee")).toBe("Action needed");
  });

  it("## Actions required with a list", () => {
    expect(askedQuestion("Deploy prepared.\n\n## Actions required\n1. Approve the DNS change\n2. Rotate the key")).toBe(
      "Actions required",
    );
  });

  it("not when 'Action needed' is the first heading and a later non-ask heading ends the reply with a status table", () => {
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

  it("not for 'no action needed.' as a plain closing sentence, nor a 'No action needed' heading", () => {
    expect(askedQuestion("All tests pass.\n\n## Summary\n- built\n- tested\n\nno action needed.")).toBeNull();
    expect(askedQuestion("All tests pass.\n\n## No action needed\n- built\n- tested")).toBeNull();
    expect(askedQuestion("All tests pass.\n\n**No actions required:**\n- built")).toBeNull();
  });

  it("not for a table row holding '❗ needed'", () => {
    expect(askedQuestion("Status:\n\n| Task | State |\n|---|---|\n| restart | ❗ needed |")).toBeNull();
  });
});

describe("askedQuestion: leaves other replies alone", () => {
  it("(c) a ? only inside a code block", () => {
    const reply = `Fixed the regex:\n\n${FENCE}ts\nconst re = /a?b/;\nconst ok = x ? 1 : 2?\n${FENCE}`;
    expect(askedQuestion(reply)).toBeNull();
  });

  it("inline code keeps its words in the question", () => {
    expect(askedQuestion("Should I add it to `writeTriggerFile` now?")).toBe("Should I add it to writeTriggerFile now?");
  });

  it("(c) a ? only inside inline code or a quote", () => {
    expect(askedQuestion("The flag is `--recent?`")).toBeNull();
    expect(askedQuestion('The user asked "why?"')).toBeNull();
    expect(askedQuestion("> Is this right?")).toBeNull();
  });

  it("(d) a reply ending in a statement", () => {
    expect(askedQuestion("Did it work? Yes: all 40 tests pass.\n\nThe change is in place.")).toBeNull();
  });

  it("(e) a URL with a ? query", () => {
    expect(askedQuestion("Docs are at https://example.com/search?q=needs-you")).toBeNull();
    expect(askedQuestion("See https://example.com/a?")).toBeNull();
  });

  it("a rhetorical question mid-text", () => {
    const reply = "Why did it fail? The cache key ignored size.\n\nFixed and verified.";
    expect(askedQuestion(reply)).toBeNull();
  });

  it("a non-decision heading at the end", () => {
    expect(askedQuestion("Done.\n\n## Next steps\n1. Rebuild dist\n2. Run tests")).toBeNull();
  });

  it("empty input", () => {
    expect(askedQuestion("")).toBeNull();
    expect(askedQuestion(null)).toBeNull();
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
  it("is the last assistant text when the turn ended on it", () => {
    const jsonl = [userPrompt("hi"), line({ type: "assistant", message: { content: [{ type: "thinking", thinking: "" }] } }), assistantText("Which one?"), line({ type: "last-prompt", lastPrompt: "hi" })].join("\n");
    expect(finalReplyText(jsonl)).toBe("Which one?");
  });

  it("is null once a new prompt (typed or from a peer) follows the reply", () => {
    expect(finalReplyText([assistantText("Which one?"), userPrompt("the first")].join("\n"))).toBeNull();
  });

  it("skips meta and sidechain entries, and a cut first line", () => {
    const jsonl = ['tail of a cut line"}', assistantText("Which one?"), line({ type: "user", isMeta: true, message: { content: "<local-command-stdout/>" } }), line({ type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "sub" }] } })].join("\n");
    expect(finalReplyText(jsonl)).toBe("Which one?");
  });

  it("is null when the newest message is a tool call", () => {
    expect(finalReplyText(line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: "Bash", input: {} }] } }))).toBeNull();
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

  it("is null for a missing path", async () => {
    expect(await readAskedQuestion(join(dir, "missing.jsonl"))).toBeNull();
    expect(await readAskedQuestion(undefined)).toBeNull();
  });
});

describe("question vs waiting", () => {
  it("a waiting permission prompt still classifies as permission", () => {
    const w = classifyWaiting({ status: "waiting", waitingFor: "permission prompt", asksUser: "Which one?" });
    expect(w.kind).toBe("permission");
  });

  it("an idle session that asked is a question that needs you", () => {
    const w = classifyWaiting({ status: "idle", asksUser: "Which commands come after session-info?" });
    expect(w.kind).toBe("question");
    expect(w.label).toBe("Asked you a question");
    expect(needsYou({ status: "idle", asksUser: "Which commands come after session-info?" })).toBe(true);
    expect(waitingSummary(w)).toBe("Asked you a question · Which commands come after session-info?");
  });

  it("a question whose text reads like a permission prompt is still a question", () => {
    const w = classifyWaiting({ status: "idle", waitingFor: "permission prompt", asksUser: "permission prompt" });
    expect(w.kind).toBe("question");
  });

  it("a busy session's stale question does not count", () => {
    expect(classifyWaiting({ status: "busy", asksUser: "Which one?" }).kind).toBe("other");
    expect(needsYou({ status: "busy", asksUser: "Which one?" })).toBe(false);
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
