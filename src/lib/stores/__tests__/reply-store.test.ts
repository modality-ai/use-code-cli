import { describe, expect, it } from "bun:test";
import { findRepliesForTarget, recordReply, removeReply } from "../reply-store";
import { pruneSelfReplies, type ReplyRecord } from "../helper/reply-record";
import { useTempHome } from "../../__tests__/session-fixture";
import { inTurn } from "../../__tests__/named-cases";

const home = useTempHome("rl-");

describe("pruneSelfReplies", () => {
  const mk = (target: string): ReplyRecord => ({
    inReplyTo: "msg-1",
    targetSessionId: target,
    msgId: "m",
    at: 1,
  });

  it("pruneSelfReplies", () => inTurn({
    "removes entries whose target is the sender session": () => {
      const records = [mk("sender-session"), mk("other-session")];
      const kept = pruneSelfReplies(records, "sender-session");
      expect(kept).toHaveLength(1);
      expect(kept[0]!.targetSessionId).toBe("other-session");
    },
    "keeps all entries when none target the sender": () => {
      const records = [mk("a"), mk("b")];
      expect(pruneSelfReplies(records, "sender-session")).toHaveLength(2);
    },
    "returns empty when all target the sender": () => {
      const records = [mk("sender-session"), mk("sender-session")];
      expect(pruneSelfReplies(records, "sender-session")).toHaveLength(0);
    },
    "does not mutate the input array": () => {
      const records = [mk("sender-session"), mk("other")];
      const copy = [...records];
      pruneSelfReplies(records, "sender-session");
      expect(records).toEqual(copy);
    },
  }, home.fresh));
});

describe("findRepliesForTarget", () => {
  it("findRepliesForTarget", () => inTurn({
    "returns only replies whose target matches": async () => {
      await recordReply({ inReplyTo: "m1", targetSessionId: "t1", msgId: "a", at: 1 });
      await recordReply({ inReplyTo: "m2", targetSessionId: "t2", msgId: "b", at: 2 });
      await recordReply({ inReplyTo: "m3", targetSessionId: "t1", msgId: "c", at: 3 });
      const res = await findRepliesForTarget("t1");
      expect(res).toHaveLength(2);
      expect(res.map((r) => r.inReplyTo).sort()).toEqual(["m1", "m3"]);
    },
    "returns empty when no replies": async () => {
      expect(await findRepliesForTarget("nope")).toEqual([]);
    },
  }, home.fresh));
});

describe("removeReply", () => {
  it("removeReply", () => inTurn({
    "removes matching inReplyTo + target and returns count": async () => {
      await recordReply({ inReplyTo: "m1", targetSessionId: "t1", msgId: "a", at: 1 });
      await recordReply({ inReplyTo: "m2", targetSessionId: "t1", msgId: "b", at: 2 });
      const removed = await removeReply("m1", "t1");
      expect(removed).toBe(1);
      const remaining = await findRepliesForTarget("t1");
      expect(remaining).toHaveLength(1);
      expect(remaining[0]!.inReplyTo).toBe("m2");
    },
    "returns 0 when nothing matches": async () => {
      await recordReply({ inReplyTo: "m1", targetSessionId: "t1", msgId: "a", at: 1 });
      expect(await removeReply("nope", "t1")).toBe(0);
      expect(await removeReply("m1", "other")).toBe(0);
    },
  }, home.fresh));
});
