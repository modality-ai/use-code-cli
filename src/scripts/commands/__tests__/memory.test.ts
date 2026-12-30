import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { memoryCommand, type MemoryArgs } from "../memory";
import { named } from "../../../lib/__tests__/named-cases";

const root = mkdtempSync(join(tmpdir(), "mem-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** One memory file on disk, as readMemoryFiles reports it. */
function memory(file: string, content: string, over: Record<string, unknown> = {}) {
  const path = join(root, "memory", file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return { project: "w-alpha", cwd: "/w/alpha", file, path, updatedAt: Date.now(), ...over };
}

/** A memory file in the frontmatter format Claude Code writes. */
const described = (description: string) =>
  `---\nname: example\ndescription: ${description}\nmetadata:\n  type: project\n---\n\nbody\n`;

const run = (files: unknown[], args: Partial<MemoryArgs> = {}) =>
  memoryCommand.create!({ readMemoryFiles: async () => files as any })(args as MemoryArgs) as Promise<any>;

describe("memory", () => {
  it("lists each file with its project and its description, or its first line without one", async () => {
    const r = await run([
      memory("feedback-thing.md", described("Prefer bun over node.")),
      memory("nested/note.md", "# A plain heading\nsecond line\n"),
    ]);
    expect(r.success).toBe(true);
    for (const part of ["memory/feedback-thing.md", "Prefer bun over node.", "/w/alpha", "memory/nested/note.md", "A plain heading"]) {
      expect(r.message).toContain(part);
    }
  });

  it("--search keeps matching files only, case-insensitively, with the first matching line", async () => {
    const files = [
      memory("hit.md", "line one\nline two has Deploy here\nline three\n"),
      memory("miss.md", "the launcher is broken\n", { cwd: "/w/beta" }),
    ];
    for (const search of ["deploy", "DEPLOY"]) {
      await named(search, async () => {
        const r = await run(files, { search });
        expect(r.success).toBe(true);
        expect(r.message).toContain("match: 1 hit · line 2");
        expect(r.message).toContain("line two has Deploy here");
        expect(r.data).toHaveLength(1);
        expect(r.data[0]).toMatchObject({ file: "hit.md", cwd: "/w/alpha", matches: 1, path: files[0]!.path });
      });
    }
  });

  it("says so when nothing matches, or there is no memory at all", async () => {
    const none = await run([memory("a.md", "alpha\n"), memory("b.md", "beta\n")], { search: "zzz-nope" });
    expect(none.success).toBe(true);
    expect(none.message).toContain('No memory files contain "zzz-nope"');
    expect(none.message).toContain("searched 2 files");

    const empty = await run([]);
    expect(empty.success).toBe(true);
    expect(empty.message).toContain("No memory files found");
  });

  it("--limit caps the newest files and says how many were hidden", async () => {
    const files = ["three", "two", "one"].map((n, i) => memory(`${n}.md`, described(n), { updatedAt: Date.parse("2026-10-26T10:00:00Z") - i * 86_400_000 }));
    const r = await run(files, { limit: "2" });
    expect(r.success).toBe(true);
    expect(r.message).toContain("three.md");
    expect(r.message).toContain("two.md");
    expect(r.message).not.toContain("one.md");
    expect(r.message).toContain("1 older memory file hidden");
    expect(() => memoryCommand.inputSchema!.parse({ limit: "0" })).toThrow("must be a positive integer");
  });

  it("--files prints one path per line: no default limit, no notice, no description", async () => {
    const files = Array.from({ length: 25 }, (_, i) => memory(`file-${i}.md`, described(`memory ${i}`)));
    const lines = (r: any) => r.message.trimEnd().split("\n") as string[];

    const all = await run(files, { files: true });
    expect(all.success).toBe(true);
    expect(lines(all)).toHaveLength(25);
    expect(lines(all).every((l) => /\/memory\/file-\d+\.md$/.test(l))).toBe(true);

    const limited = await run(files, { files: true, limit: "1" });
    expect(lines(limited)).toHaveLength(1);
    expect(limited.message).toContain("file-0.md");
    expect(limited.message).not.toContain("hidden");

    const searched = await run(files, { files: true, search: "memory 24" });
    expect(lines(searched)).toHaveLength(1);
    expect(searched.message).toContain("file-24.md");
  });

  it("--files shortens the home prefix to ~", async () => {
    const path = join(process.env.HOME || homedir(), ".claude", "projects", "w-alpha", "memory", "note.md");
    const r = await run([{ project: "w-alpha", cwd: "/w/alpha", file: "note.md", path, updatedAt: Date.now() }], { files: true });
    expect(r.success).toBe(true);
    expect(r.message).toContain("~/.claude/projects/");
    expect(r.message).toContain("/memory/note.md");
  });
});
