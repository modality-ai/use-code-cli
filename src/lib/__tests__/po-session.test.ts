import { describe, expect, it } from "bun:test";
import { recognizePoSession, type PoCandidate } from "../po-session";
import { named } from "./named-cases";

// `hero` rides along on real sessions; recognition must ignore it.
type HeroSession = PoCandidate & { hero?: string | null };

const s = (name: string, extra: Omit<Partial<HeroSession>, "name"> = {}): HeroSession & { name: string } => ({
  name,
  sessionId: `id-${name}`,
  ...extra,
});

const names = (list: PoCandidate[], projectPo?: string | null) =>
  list
    .filter((x) => x === recognizePoSession(list, projectPo))
    .map((x) => x.name);

describe("recognizePoSession", () => {
  it("is the session with exactly the configured name or id, whatever its hero", async () => {
    await named("recognizes the session the project names as PO, and only it", async () => {
      const list = [s("po-use-code-cli", { hero: "SARAH" }), s("use-code-cli-10", { hero: "SARAH" })];
      expect(names(list, "po-use-code-cli")).toEqual(["po-use-code-cli"]);
      expect(names(list, "use-code-cli-10")).toEqual(["use-code-cli-10"]);
    });
    await named("the configured name wins even when another session is SARAH", async () => {
      const list = [s("sarah-one", { hero: "SARAH" }), s("the-po", { hero: "JAMES" })];
      expect(names(list, "the-po")).toEqual(["the-po"]);
    });
    await named("matches a session addressed only by its session id", async () => {
      const list = [{ sessionId: "po-by-id", hero: "JAMES" }];
      expect(recognizePoSession(list, "po-by-id")).toBe(list[0]!);
    });
    await named("trims and compares the configured name exactly", async () => {
      const list = [s("po-x")];
      expect(recognizePoSession(list, "  po-x \n")).toBe(list[0]!);
      expect(recognizePoSession(list, "po")).toBeUndefined();
    });
  });

  it("is nobody without a configured match, SARAH included", async () => {
    await named("ignores hero: SARAH is not the PO unless the project names it", async () => {
      const list = [s("a", { hero: "JAMES" }), s("po-elsewhere", { hero: "SARAH" }), s("po-other", { hero: "sarah" })];
      expect(recognizePoSession(list, "po-use-code-cli")).toBeUndefined();
    });
    await named("no PO configured: nothing is recognized, even with a SARAH session", async () => {
      const list = [s("a", { hero: "SARAH" })];
      expect(recognizePoSession(list, "")).toBeUndefined();
      expect(recognizePoSession(list, null)).toBeUndefined();
      expect(recognizePoSession(list)).toBeUndefined();
    });
    await named("empty or missing list: undefined", async () => {
      expect(recognizePoSession([], "po-use-code-cli")).toBeUndefined();
      expect(recognizePoSession(null, "po-use-code-cli")).toBeUndefined();
    });
  });
});
