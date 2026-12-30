import { describe, expect, it } from "bun:test";
import { classifySender, isCommandCaveat, isHumanSender, senderBody, senderLabel, typedInput } from "../message-sender";
import { parseTranscript } from "../transcript";
import { named } from "./named-cases";

const PEER_TEXT =
  'Another Claude session sent a message:\n<cross-session-message from="uds:/tmp/cc-socks/1.sock" from-session="abc" from-name="use-code-cli-1225-1639">\nPETER → SARAH: Task B done\n</cross-session-message>\n\nThis came from another Claude session — not typed by your user.';
const STATUS_TEXT = '[Automated status report] Agent "use-code-cli-1225-1545" (session id: 4ec9) in project "use-code-cli" transitioned busy -> idle.';
const CHECKIN_TEXT = "Hourly check-in for 09:00 - 10:00 (UTC). Reply with a short status:\n\n1. What happened";
const TASK_TEXT =
  '<task-notification>\n<task-id>b6w7wuo7h</task-id>\n<status>completed</status>\n<summary>Background command "Run tests" completed (exit code 0)</summary>\n</task-notification>';

describe("classifySender", () => {
  it("human stays You: origin human, and an old entry with no origin and not meta", () => {
    expect(classifySender({ origin: { kind: "human" }, text: "fix the bug" })).toEqual({ kind: "human" });
    expect(classifySender({ text: "fix the bug" })).toEqual({ kind: "human" });
    expect(senderLabel({ kind: "human" })).toBe("❯ You");
    expect(senderLabel(undefined)).toBe("❯ You");
  });

  it("every non-human origin has its own label, never You", async () => {
    await named("a peer cross-session message is named by its envelope's from-name", async () => {
      const s = classifySender({ origin: { kind: "peer" }, isMeta: true, text: PEER_TEXT });
      expect(s).toEqual({ kind: "peer", name: "use-code-cli-1225-1639" });
      expect(senderLabel(s)).toBe("📨 From use-code-cli-1225-1639");
    });
    await named("a peer with no from-name falls back to origin.name, else the generic header", async () => {
      expect(classifySender({ origin: { kind: "peer", name: "po" }, text: "hello" })).toEqual({ kind: "peer", name: "po" });
      const s = classifySender({ origin: { kind: "peer", from: "unknown" } as any, isMeta: true, text: "<cross-session-message>\nhello\n</cross-session-message>" });
      expect(s).toEqual({ kind: "automated" });
      expect(senderLabel(s)).toBe("🤖 Automated");
    });
    await named("an automated status report names the session it reports on", async () => {
      const s = classifySender({ origin: { kind: "peer" }, isMeta: true, text: STATUS_TEXT });
      expect(s).toEqual({ kind: "status", name: "use-code-cli-1225-1545" });
      expect(senderLabel(s)).toBe("⚙ Status report · use-code-cli-1225-1545");
    });
    await named("an hourly check-in", async () => {
      const s = classifySender({ origin: { kind: "peer" }, isMeta: true, text: CHECKIN_TEXT });
      expect(s).toEqual({ kind: "checkin" });
      expect(senderLabel(s)).toBe("⏱ Check-in");
    });
    await named("a background task notification carries its summary", async () => {
      const s = classifySender({ origin: { kind: "task-notification" }, text: TASK_TEXT });
      expect(s).toEqual({ kind: "task", summary: 'Background command "Run tests" completed (exit code 0)' });
      expect(senderLabel(s)).toBe('⏱ Background task · Background command "Run tests" completed (exit code 0)');
      // The tag alone, with no origin, is enough.
      expect(classifySender({ text: TASK_TEXT }).kind).toBe("task");
    });
    await named("anything else non-human is generic: meta notes, subagent hand-backs, other origins, continuations", async () => {
      expect(classifySender({ isMeta: true, text: "<local-command-caveat>x</local-command-caveat>" }).kind).toBe("automated");
      expect(classifySender({ origin: { kind: "peer" }, isMeta: true, text: '<agent-message from="a1">\nreport\n</agent-message>' }).kind).toBe("automated");
      expect(classifySender({ origin: { kind: "cron" }, text: "run it" }).kind).toBe("automated");
      expect(classifySender({ text: "This session is being continued from a previous conversation that ran out of context." }).kind).toBe("automated");
      // The prefix alone, with no origin, envelope or meta mark, is enough.
      expect(classifySender({ text: "Another Claude session sent a message:\nhello" }).kind).toBe("automated");
    });
  });

  it("a command's output and an interrupt mark are nobody's message", async () => {
    await named("a command's output and an interrupt mark are nobody's message", async () => {
      for (const text of [
        "<local-command-stdout>ok</local-command-stdout>",
        "<local-command-stderr>no</local-command-stderr>",
        "<bash-stdout>a\nb</bash-stdout><bash-stderr></bash-stderr>",
      ]) expect(classifySender({ text })).toEqual({ kind: "output" });
      for (const text of ["[Request interrupted by user]", "[Request interrupted by user for tool use]"])
        expect(classifySender({ text })).toEqual({ kind: "interrupt" });
      expect(senderLabel({ kind: "output" })).toBe("⚙ Command output");
      expect(senderLabel({ kind: "interrupt" })).toBe("⏹ Interrupted");
      expect(isHumanSender({ kind: "output" })).toBe(false);
    });
    await named("output that prints a closing tag itself is still output", async () => {
      const text = "<bash-stdout>grep: </bash-stdout> found\n</bash-stdout><bash-stderr></bash-stderr>";
      expect(classifySender({ text })).toEqual({ kind: "output" });
    });
  });

  it("many repeated tags are read in linear time (a backtracking regex would never finish)", () => {
    const repeated = (tag: string) => `<${tag}>` + `</${tag}><${tag}>`.repeat(5000) + "x";
    const start = performance.now();
    expect(classifySender({ text: repeated("bash-stdout") })).toEqual({ kind: "human" });
    expect(typedInput({ text: repeated("command-name") })).toBeNull();
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("typed text that mentions them, or IS one with origin human, stays You; so does a typed command", () => {
    for (const text of [
      "why does it print <local-command-stdout>ok</local-command-stdout>?",
      "<bash-stdout>x</bash-stdout> what does this mean",
      "it said [Request interrupted by user] again",
      "[Request interrupted by user] why?",
      "<command-name>/mcp</command-name>\n<command-message>mcp</command-message>",
      "<bash-input>ls</bash-input>",
    ]) expect(classifySender({ text })).toEqual({ kind: "human" });
    expect(classifySender({ origin: { kind: "human" }, text: "[Request interrupted by user]" })).toEqual({ kind: "human" });
    // A peer that quotes one is still a peer.
    expect(classifySender({ origin: { kind: "peer", name: "po" }, text: "[Request interrupted by user]" })).toEqual({ kind: "peer", name: "po" });
  });

  it("isHumanSender: only human, or no sender at all", () => {
    expect(isHumanSender(undefined)).toBe(true);
    expect(isHumanSender({ kind: "human" })).toBe(true);
    expect(isHumanSender({ kind: "peer", name: "x" })).toBe(false);
  });
});

describe("senderBody", () => {
  it("keeps every word, dropping only the tags that wrap it", async () => {
    await named("drops a local command's tags, and keeps the bash tags its renderer reads", async () => {
      expect(senderBody({ kind: "output" }, "<local-command-stdout>ok</local-command-stdout>")).toBe("ok");
      const bash = "<bash-stdout>a</bash-stdout><bash-stderr></bash-stderr>";
      expect(senderBody({ kind: "output" }, bash)).toBe(bash);
    });
    await named("keeps every word; task tags read as lines", async () => {
      expect(senderBody({ kind: "task" }, TASK_TEXT)).toBe('task-id: b6w7wuo7h\nstatus: completed\nsummary: Background command "Run tests" completed (exit code 0)');
      expect(senderBody({ kind: "automated" }, '<agent-message from="a1">\nreport\n</agent-message>')).toBe("report");
      expect(senderBody({ kind: "human" }, "<b>as typed</b>")).toBe("<b>as typed</b>");
    });
  });
});

describe("parseTranscript sets the sender on every user entry", () => {
  const J = (o: unknown) => JSON.stringify(o);
  it("human, peer, status, task and a queued human prompt", () => {
    const out = parseTranscript([
      J({ type: "user", origin: { kind: "human" }, message: { content: "fix it" } }),
      J({ type: "user", origin: { kind: "peer", msg_id: "m1" }, isMeta: true, message: { content: PEER_TEXT } }),
      J({ type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", prompt: STATUS_TEXT, origin: { kind: "peer", msg_id: "m2" }, isMeta: true, source_uuid: "s2" } }),
      J({ type: "user", origin: { kind: "task-notification" }, message: { content: TASK_TEXT } }),
      J({ type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", prompt: "also this", origin: { kind: "human" }, source_uuid: "s3" } }),
    ]);
    expect(out.map((e) => [e.sender?.kind, e.text.split("\n")[0]])).toEqual([
      ["human", "fix it"],
      ["peer", "PETER → SARAH: Task B done"],
      ["status", STATUS_TEXT],
      ["task", "task-id: b6w7wuo7h"],
      ["human", "also this"],
    ]);
  });
});

describe("typedInput: what the person typed, recorded as tags", () => {
  const command = (name: string, args = "") => `<command-name>${name}</command-name>\n            <command-message>x</command-message>\n            <command-args>${args}</command-args>`;
  it("a recorded command or shell line reads as typed", async () => {
    await named("a command record reads as typed, in any tag order, and says it is a command", async () => {
      expect(typedInput({ text: command("/clear") })).toEqual({ text: "/clear", command: true });
      expect(typedInput({ text: command("/goal", " ship it\ntoday ") })).toEqual({ text: "/goal ship it\ntoday", command: true });
      expect(typedInput({ text: "<command-message>x</command-message>\n<command-name>/a:b</command-name>" })).toEqual({ text: "/a:b", command: true });
    });
    await named("a shell line reads as !line, and is not a slash command", async () => {
      expect(typedInput({ text: "<bash-input>pwd</bash-input>" })).toEqual({ text: "!pwd" });
      expect(typedInput({ text: "<bash-input>cat <<E\na\nE</bash-input>" })).toEqual({ text: "!cat <<E\na\nE" });
    });
  });

  it("only a WHOLE record counts: text that mentions a tag, or has an origin, is left alone", () => {
    for (const text of [
      `why does ${command("/clear")} show?`,
      `${command("/clear")} is what I see`,
      "<bash-input>pwd</bash-input> what is this",
      "it says <bash-input>pwd</bash-input>",
      "<command-message>x</command-message>",
      "/clear",
    ]) expect(typedInput({ text })).toBeNull();
    expect(typedInput({ origin: { kind: "human" }, text: command("/clear") })).toBeNull();
    expect(typedInput({ origin: { kind: "peer" }, text: "<bash-input>pwd</bash-input>" })).toBeNull();
  });

  it("the caveat is a whole isMeta note only", () => {
    const text = "<local-command-caveat>x</local-command-caveat>";
    expect(isCommandCaveat({ isMeta: true, text })).toBe(true);
    expect(isCommandCaveat({ text })).toBe(false);
    expect(isCommandCaveat({ isMeta: true, text: `${text} and more` })).toBe(false);
  });
});
