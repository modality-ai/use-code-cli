import { describe, expect, it } from "bun:test";
import { MAX_REPLY_HOP } from "../../config/constants";
import {
  appendReplyInstruction,
  hasReplyInstruction,
  isAutoReply,
  parseReplyMeta,
  replyInstruction,
  replyMarker,
  stripReplyMarkers,
} from "../reply";
import { named } from "./named-cases";

describe("reply instruction", () => {
  it("the instruction names the sender, the message id and the answered id, when there are any", async () => {
    await named("appends a terminal instruction and a marker naming the sender", async () => {
      expect(appendReplyInstruction("ping", "caller", { msgId: "msg-1" })).toBe(
        "ping\n\nWhen you're done, report back with `!use-code-cli talk caller \"<your answer>\" --in-reply-to msg-1 --one-way`\n<!-- use-code-cli:auto-reply hop=1 id=msg-1 -->",
      );
    });
    await named("omits --in-reply-to when no msg_id is provided", async () => {
      expect(replyInstruction("caller")).toBe(
        "When you're done, report back with `!use-code-cli talk caller \"<your answer>\" --one-way`",
      );
    });
    await named("carries the answered msg_id when the message is a reply", async () => {
      const out = appendReplyInstruction("on it", "caller", {
        msgId: "msg-2",
        inReplyTo: "msg-1",
      });
      expect(out).toContain("<!-- use-code-cli:auto-reply hop=1 id=msg-2 re=msg-1 -->");
    });
  });

  it("a message that is a reply, already says how to reply or has no known sender is left alone", async () => {
    await named("leaves the message alone when the sender is unknown", async () => {
      expect(appendReplyInstruction("ping", undefined)).toBe("ping");
    });
    await named("does not duplicate an instruction the message already carries", async () => {
      const message = "done. use-code-cli talk someone --one-way";
      expect(hasReplyInstruction(message)).toBe(true);
      expect(appendReplyInstruction(message, "caller")).toBe(message);
    });
    await named("recognises --in-reply-to as an instruction too", async () => {
      expect(
        hasReplyInstruction("done. use-code-cli talk someone --in-reply-to abc"),
      ).toBe(true);
    });
    await named("never annotates an automatic reply — the loop stops after one hop", async () => {
      const reply = "Done.\n<!-- use-code-cli:auto-reply hop=1 id=msg-1 -->";
      expect(isAutoReply(reply)).toBe(true);
      expect(appendReplyInstruction(reply, "caller")).toBe(reply);
    });
  });

  it("keeps a long message whole — truncation used to cut the payload tail", () => {
    // A >120-char message whose distinctive tail is exactly what truncation
    // (slice(0, 119)) would have dropped: the full body must survive verbatim.
    const message =
      "check the tunnel: the persisted URL https://old.trycloudflare.com was deleted at 13:02 and the relaunch produced https://new.trycloudflare.com — report both";
    const out = appendReplyInstruction(message, "caller", { msgId: "msg-2" });
    expect(out).toContain(message);
  });

  it("ignores a bare mention, such as a quoted log", () => {
    expect(hasReplyInstruction("the log shows use-code-cli talk worker failed")).toBe(
      false,
    );
    expect(
      appendReplyInstruction("the log shows use-code-cli talk worker failed", "caller"),
    ).toContain("report back with");
  });

  it("replaces a hop=0 marker instead of stacking another", () => {
    const out = appendReplyInstruction(
      "please run it\n<!-- use-code-cli:auto-reply hop=0 id=old -->",
      "caller",
      { msgId: "new" },
    );
    expect(out).toBe(
      "please run it\n\nWhen you're done, report back with `!use-code-cli talk caller \"<your answer>\" --in-reply-to new --one-way`\n<!-- use-code-cli:auto-reply hop=1 id=new -->",
    );
  });
});

describe("reply marker", () => {
  it("builds every attribute it is given", () => {
    expect(replyMarker(2, { msgId: "a", inReplyTo: "b" })).toBe(
      "<!-- use-code-cli:auto-reply hop=2 id=a re=b -->",
    );
  });

  it("reads the newest marker; only one without a hop count or past hop 0 is a reply", async () => {
    await named("parses hop and ids", async () => {
      expect(
        parseReplyMeta("hi\n<!-- use-code-cli:auto-reply hop=3 id=a re=b -->"),
      ).toEqual({ hop: 3, id: "a", inReplyTo: "b" });
    });
    await named("ignores prose and returns undefined without a marker", async () => {
      expect(parseReplyMeta("just a message")).toBeUndefined();
    });
    await named("lets the newest quoted marker win", async () => {
      expect(
        parseReplyMeta(
          "old\n<!-- use-code-cli:auto-reply hop=0 id=one -->\nnew\n<!-- use-code-cli:auto-reply hop=1 id=two -->",
        ),
      ).toEqual({ hop: 1, id: "two", inReplyTo: undefined });
    });
    await named("treats a marker without a hop count as a reply", async () => {
      expect(parseReplyMeta("<!-- use-code-cli:auto-reply -->")?.hop).toBe(
        MAX_REPLY_HOP,
      );
      expect(isAutoReply("<!-- use-code-cli:auto-reply -->")).toBe(true);
    });
    await named("is not triggered by a hop=0 marker", async () => {
      expect(isAutoReply("<!-- use-code-cli:auto-reply hop=0 -->")).toBe(false);
    });
  });

  it("strips markers without touching the message", () => {
    expect(
      stripReplyMarkers(
        "please run it\n\n<!-- use-code-cli:auto-reply hop=0 -->\n",
      ),
    ).toBe("please run it");
  });
});
