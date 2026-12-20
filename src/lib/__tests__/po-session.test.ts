import { describe, expect, it } from "bun:test";
import { recognizePoSession, type PoCandidate } from "../po-session";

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
  it("recognizes the session the project names as PO, and only it", () => {
    const list = [s("po-use-code-cli", { hero: "SARAH" }), s("use-code-cli-10", { hero: "SARAH" })];
    expect(names(list, "po-use-code-cli")).toEqual(["po-use-code-cli"]);
    expect(names(list, "use-code-cli-10")).toEqual(["use-code-cli-10"]);
  });

  it("ignores hero: SARAH is not the PO unless the project names it", () => {
    const list = [s("a", { hero: "JAMES" }), s("po-elsewhere", { hero: "SARAH" }), s("po-other", { hero: "sarah" })];
    expect(recognizePoSession(list, "po-use-code-cli")).toBeUndefined();
  });

  it("no PO configured: nothing is recognized, even with a SARAH session", () => {
    const list = [s("a", { hero: "SARAH" })];
    expect(recognizePoSession(list, "")).toBeUndefined();
    expect(recognizePoSession(list, null)).toBeUndefined();
    expect(recognizePoSession(list)).toBeUndefined();
  });

  it("empty or missing list: undefined", () => {
    expect(recognizePoSession([], "po-use-code-cli")).toBeUndefined();
    expect(recognizePoSession(null, "po-use-code-cli")).toBeUndefined();
  });

  it("the configured name wins even when another session is SARAH", () => {
    const list = [s("sarah-one", { hero: "SARAH" }), s("the-po", { hero: "JAMES" })];
    expect(names(list, "the-po")).toEqual(["the-po"]);
  });

  it("matches a session addressed only by its session id", () => {
    const list = [{ sessionId: "po-by-id", hero: "JAMES" }];
    expect(recognizePoSession(list, "po-by-id")).toBe(list[0]!);
  });

  it("trims and compares the configured name exactly", () => {
    const list = [s("po-x")];
    expect(recognizePoSession(list, "  po-x \n")).toBe(list[0]!);
    expect(recognizePoSession(list, "po")).toBeUndefined();
  });
});
