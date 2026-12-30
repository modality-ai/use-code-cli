import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  consumeChallenge,
  getChallenge,
  latestChallengeId,
  resetChallenges,
  saveChallenge,
} from "../challenge";
import { named } from "../../__tests__/named-cases";

beforeEach(() => {
  resetChallenges();
});

afterEach(() => {
  resetChallenges();
});

describe("saveChallenge/getChallenge", () => {
  it("gives back a saved challenge until it expires", async () => {
    await named("stores and retrieves a challenge", async () => {
      saveChallenge("id1", "challenge-value");
      expect(getChallenge("id1")).toBe("challenge-value");
    });
    resetChallenges();
    await named("returns null for missing id", async () => {
      expect(getChallenge("nope")).toBeNull();
    });
    resetChallenges();
    await named("expires challenges", async () => {
      saveChallenge("id1", "challenge-value", -1000);
      expect(getChallenge("id1")).toBeNull();
    });
  });
});

describe("consumeChallenge", () => {
  it("gives a challenge once, and never an expired one", async () => {
    await named("returns and removes challenge", async () => {
      saveChallenge("id1", "challenge-value");
      expect(consumeChallenge("id1")).toBe("challenge-value");
      expect(getChallenge("id1")).toBeNull();
    });
    resetChallenges();
    await named("returns null when expired without deleting leftover? (expired)", async () => {
      saveChallenge("id1", "challenge-value", -1000);
      expect(consumeChallenge("id1")).toBeNull();
    });
  });
});

describe("latestChallengeId", () => {
  it("is the last one saved; none before the first or after a reset", async () => {
    await named("null when empty", async () => {
      expect(latestChallengeId()).toBeNull();
    });
    resetChallenges();
    await named("returns most recently inserted key", async () => {
      saveChallenge("a", "1");
      saveChallenge("b", "2");
      expect(latestChallengeId()).toBe("b");
    });
    resetChallenges();
    await named("clears all", async () => {
      saveChallenge("a", "1");
      resetChallenges();
      expect(getChallenge("a")).toBeNull();
      expect(latestChallengeId()).toBeNull();
    });
  });
});
