import { describe, expect, it } from "bun:test";
import type { SessionInfo, SessionPrompt } from "../../../lib/sessions";
import { promptsCommand, type PromptsArgs } from "../prompts";
import { eachCase, named } from "../../../lib/__tests__/named-cases";

const at = Date.parse("2026-10-26T10:00:00.000Z");

const session = (name: string, over: Partial<SessionInfo> = {}) =>
  ({ pid: 123, sessionId: `id-${name}`, name, cwd: `/w/${name}`, startedAt: at, updatedAt: at, online: true, status: "idle", ...over }) as SessionInfo;

const typed = (text: string, over: Partial<SessionPrompt> = {}) => ({ kind: "typed", line: 1, timestamp: at, text, ...over }) as SessionPrompt;

/** Run the command over fake sessions: { session name: its prompts }. */
function run(args: Partial<PromptsArgs>, transcripts: Record<string, SessionPrompt[]>, sessions = Object.keys(transcripts).map((n) => session(n))) {
  return promptsCommand.create!({
    readSessions: async () => sessions,
    readPrompts: async (s) => transcripts[s.name!] ?? [],
  })(args as PromptsArgs) as Promise<any>;
}

/** The texts listed, in order. */
const texts = (r: any) => (r.data as { text: string }[]).map((row) => row.text);

describe("prompts", () => {
  it("lists every prompt newest first, with its session, kind and line", async () => {
    const r = await run({}, {
      alpha: [
        typed("older prompt", { timestamp: at - 60_000 }),
        typed("newer prompt", { line: 2 }),
        typed("check the build", { kind: "peer", line: 3, timestamp: at - 120_000 }),
      ],
    });

    expect(r.success).toBe(true);
    expect(texts(r)).toEqual(["newer prompt", "older prompt", "check the build"]);
    expect(r.data[0]).toMatchObject({ name: "alpha", sessionId: "id-alpha", kind: "typed", line: 2 });
    const rows = r.message.split("\n\n");
    expect(rows[0]).toContain('alpha  [typed]  L2  "newer prompt"');
    expect(rows[2]).toContain('[peer]  L3  "check the build"');
  });

  it("--search and the target pick the prompts, case-insensitively, offline sessions included", async () => {
    const transcripts = {
      "use-design-05": [typed("Deploy the design")],
      "use-stock-01": [typed("deploy the stock")],
    };
    const sessions = [session("use-design-05"), session("use-stock-01", { online: false, status: "offline" })];
    const cases: Record<string, { args: Partial<PromptsArgs>; found: string[] }> = {
      "--search ignores case": { args: { search: "THE DESIGN" }, found: ["Deploy the design"] },
      "--search reads offline sessions": { args: { search: "stock" }, found: ["deploy the stock"] },
      "--filter-name limits the sessions": { args: { "filter-name": "DESIGN" }, found: ["Deploy the design"] },
      "a target with a search": { args: { target: "use-design-05", search: "deploy" }, found: ["Deploy the design"] },
      "a target alone lists its prompts": { args: { target: "use-stock-01" }, found: ["deploy the stock"] },
      "a sessionId target": { args: { target: "id-use-design-05" }, found: ["Deploy the design"] },
    };
    for (const [label, { args, found }] of Object.entries(cases)) {
      await named(label, async () => {
        const r = await run(args, transcripts, sessions);
        expect(r.success).toBe(true);
        expect(texts(r)).toEqual(found);
      });
    }
  });

  it("says where it searched when nothing matches", async () => {
    const transcripts = { alpha: [typed("nothing relevant")], beta: [typed("other")] };
    expect(await run({ search: "zzz-nope" }, transcripts)).toMatchObject({
      success: true,
      message: 'No prompts contain "zzz-nope" (searched 2 sessions).',
    });
    expect(await run({ target: "alpha", search: "zzz-nope" }, transcripts)).toMatchObject({
      success: true,
      message: 'No prompts contain "zzz-nope" in alpha.',
    });
  });

  it("--limit caps the list and says how many were hidden; a time window lists every match", async () => {
    const day = 86_400_000;
    const r = await run({ limit: "2" }, {
      alpha: [typed("one", { timestamp: at - 2 * day }), typed("two", { timestamp: at - day }), typed("three")],
    });
    expect(texts(r)).toEqual(["three", "two"]);
    expect(r.message).toContain("1 older prompt hidden");

    const many = Array.from({ length: 25 }, (_, i) => typed(`prompt ${i + 1}`, { line: i + 1, timestamp: Date.now() - (i + 1) * 60_000 }));
    expect(texts(await run({}, { alpha: many }))).toHaveLength(20);
    const windowed = await run({ since: "1h" }, { alpha: many });
    expect(texts(windowed)).toHaveLength(25);
    expect(windowed.message).not.toContain("hidden");
  });

  it("--since and --until keep only prompts inside the window", async () => {
    const minutesAgo = (n: number) => Date.now() - n * 60_000;
    const local = (day: number, h: number, m = 0, s = 0, ms = 0) => new Date(2026, 11, day, h, m, s, ms).getTime();
    const cases: Record<string, { args: Partial<PromptsArgs>; prompts: [string, number | undefined][]; found: string[] }> = {
      "--since an age": {
        args: { since: "1h" },
        prompts: [["three hours old", minutesAgo(180)], ["half an hour old", minutesAgo(30)], ["five minutes old", minutesAgo(5)]],
        found: ["five minutes old", "half an hour old"],
      },
      "--since a clock time is today's": {
        args: { since: "00:00" },
        prompts: [["yesterday", minutesAgo(25 * 60)], ["now", minutesAgo(0)]],
        found: ["now"],
      },
      "--since with --until is a closed window": {
        args: { since: "2h", until: "30m" },
        prompts: [["too old", minutesAgo(180)], ["in the window", minutesAgo(60)], ["too new", minutesAgo(5)]],
        found: ["in the window"],
      },
      "a prompt with no recorded time is outside every window": {
        args: { since: "1h" },
        prompts: [["undated", undefined]],
        found: [],
      },
      "--until <date> includes that whole day": {
        args: { until: "2026-12-19", limit: "10" },
        prompts: [["18th", local(18, 22)], ["19th midnight", local(19, 0)], ["19th late", local(19, 23, 48, 37)], ["20th midnight", local(20, 0)]],
        found: ["19th late", "19th midnight", "18th"],
      },
      "--until with a time stays precise": {
        args: { until: "2026-12-19 12:00", limit: "10" },
        prompts: [["before noon", local(19, 11)], ["after noon", local(19, 13)]],
        found: ["before noon"],
      },
      "the same date twice is exactly that day": {
        args: { since: "2026-12-19", until: "2026-12-19", limit: "10" },
        prompts: [
          ["18th, last second", local(18, 23, 59, 59)],
          ["first second", local(19, 0)],
          ["noon", local(19, 12)],
          ["last millisecond", local(19, 23, 59, 59, 999)],
          ["20th, first second", local(20, 0)],
        ],
        found: ["last millisecond", "noon", "first second"],
      },
    };
    for (const [label, { args, prompts, found }] of Object.entries(cases)) {
      await named(label, async () => {
        const r = await run(args, { alpha: prompts.map(([text, timestamp], i) => typed(text, { line: i + 1, timestamp })) });
        expect(r.success).toBe(true);
        expect(texts(r)).toEqual(found);
        if (found.length === 0) expect(r.message).toMatch(/^No prompts found since /);
      });
    }
  });

  it("a --since later than --until is an error, not an empty list", async () => {
    let read = false;
    const result = await promptsCommand.create!({
      readSessions: async () => ((read = true), []),
    })({ since: "30m", until: "2h" } as PromptsArgs);

    expect(result.success).toBe(false);
    expect(result.message).toContain("--since");
    expect(result.message).toContain("is after --until");
    expect(read).toBe(false);
  });

  it("rejects malformed option values", () => {
    eachCase(
      {
        "--since": { args: { since: "yesterday-ish" }, error: "must be a time like" },
        "--until": { args: { until: "soon-ish" }, error: "must be a time like" },
        "--limit": { args: { limit: "0" }, error: "must be a positive integer" },
        "--show": { args: { show: "abc" }, error: "must be a prompt line number" },
      },
      ({ args, error }) => expect(() => promptsCommand.inputSchema!.parse(args)).toThrow(error),
    );
  });

  it("--show prints one prompt whole by its line, with or without the L", async () => {
    const longText = `line one\n${"x".repeat(300)}`;
    const transcripts = { alpha: [typed("other"), typed(longText, { line: 61, timestamp: Date.now() - 1 })] };
    for (const args of [{ show: "L61" }, { show: "61" }, { show: "L61", since: "1h" }]) {
      await named(JSON.stringify(args), async () => {
        const r = await run(args, transcripts);
        expect([r.success, r.result]).toEqual([true, longText]);
      });
    }
    const missing = await run({ show: "L99" }, transcripts);
    expect(missing.success).toBe(false);
    expect(missing.message).toContain("No prompt at line 99");
  });

  it("refuses an unknown or ambiguous target", async () => {
    const transcripts = { "use-design-05": [typed("a")], "use-design-06": [typed("b")] };

    const unknown = await run({ target: "nope", search: "deploy" }, transcripts);
    expect(unknown.success).toBe(false);
    expect(unknown.message).toContain('No session matches "nope"');
    expect(unknown.message).toContain("--search");

    const ambiguous = await run({ target: "use-design", search: "deploy" }, transcripts);
    expect(ambiguous.success).toBe(false);
    // Candidates are addressed by their stable sessionId, never a pid.
    for (const part of ["ambiguous", "use-design-05", "use-design-06", "id=id-use-design-05", "id=id-use-design-06", "use a full name or sessionId"]) {
      expect(ambiguous.message).toContain(part);
    }
    expect(ambiguous.message).not.toContain("pid=");
  });

  it("--add writes to the one targeted session, and to none when the target is unclear", async () => {
    const sessions = [session("alpha"), session("beta")];
    const added: string[] = [];
    const add = (target?: string) =>
      promptsCommand.create!({
        readSessions: async () => sessions,
        appendPrompt: async (s, text) => (added.push(`${s.name}: ${text}`), 7),
      })({ target, add: "new prompt" } as PromptsArgs) as Promise<any>;

    expect((await add()).message).toContain("Multiple sessions match");
    expect((await add("nope")).message).toContain('No session matches "nope"');
    expect(added).toEqual([]);

    expect(await add("beta")).toMatchObject({ success: true, message: "Added prompt to beta (L7).", data: [{ sessionId: "id-beta", line: 7, text: "new prompt" }] });
    expect(added).toEqual(["beta: new prompt"]);
  });
});
