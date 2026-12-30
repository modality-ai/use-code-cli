import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoclean } from "../autoclean";
import { encodeProjectDir } from "../sessions";
import { named } from "./named-cases";
import { scopedEnv } from "../testing/scoped-env";

const testEnv = scopedEnv();

const dirs: string[] = [];
const originalEnv = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
const originalCwd = process.cwd();

interface Setup {
  home: string;
  workdir: string;
  projectDir: string;
}

async function setup(transcripts: Array<{ id: string; mtime: number }>): Promise<Setup> {
  const root = await mkdtemp(join(tmpdir(), "autoclean-"));
  dirs.push(root);
  const home = join(root, "home");
  // autoclean reports canonical project paths; /var -> /private/var on macOS.
  const workdir = join(realpathSync(root), "repo");
  const projectDir = join(home, ".claude", "projects", encodeProjectDir(workdir));
  await mkdir(projectDir, { recursive: true });
  await mkdir(join(home, ".claude", "sessions"), { recursive: true });
  await mkdir(workdir, { recursive: true });
  testEnv.set("HOME", home);
  testEnv.unset("CLAUDE_CONFIG_DIR");
  process.chdir(workdir);

  for (const t of transcripts) {
    const path = join(projectDir, `${t.id}.jsonl`);
    await writeFile(path, JSON.stringify({ cwd: workdir, sessionId: t.id }) + "\n");
    const when = new Date(t.mtime);
    await utimes(path, when, when);
  }
  return { home, workdir, projectDir };
}

afterEach(async () => {
  process.chdir(originalCwd);
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) testEnv.unset(key);
    else testEnv.set(key, value);
  }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("autoclean", () => {
  it("refuses a bad keep, and a project that is unknown or ambiguous", async () => {
    await named("rejects a non-positive keep", async () => {
      expect(await autoclean({ keep: "0" })).toMatchObject({
        success: false,
        message: "keep must be a positive integer >= 1, e.g. --keep 50",
      });
      expect(await autoclean({ keep: "abc" })).toMatchObject({ success: false });
    });
    await named("fails when no project matches", async () => {
      await setup([]);
      const result = await autoclean({ keep: "5", project: "/definitely/not/here" });
      expect(result.success).toBe(false);
      expect(result.message).toContain("No project matches");
    });
    await named("reports ambiguity for a duplicated basename", async () => {
      const { workdir } = await setup([{ id: "s1", mtime: Date.now() }]);
      const other = join(dirs[0]!, "other", "repo");
      const otherDir = join(process.env.HOME!, ".claude", "projects", encodeProjectDir(other));
      await mkdir(otherDir, { recursive: true });
      await writeFile(join(otherDir, "s2.jsonl"), JSON.stringify({ cwd: other }) + "\n");
      const result = await autoclean({ keep: "5", project: "repo" });
      expect(result.success).toBe(false);
      expect(result.message).toContain("ambiguous");
      expect(result.message).toContain(workdir);
    });
  });

  it("cleans nothing when the sessions fit within keep", async () => {
    await setup([
      { id: "s1", mtime: Date.now() - 1000 },
      { id: "s2", mtime: Date.now() },
    ]);
    const result = await autoclean({ keep: "5" });
    expect(result.success).toBe(true);
    expect(result.message).toContain("Nothing to clean");
    expect(result.data).toMatchObject({ keep: 5, deleted: [] });
  });

  it("without --yes, or with --dry-run, it lists what would go and deletes nothing", async () => {
    await named("refuses to delete without --yes and lists what would go", async () => {
      const { projectDir } = await setup([
        { id: "old", mtime: Date.now() - 10_000 },
        { id: "new", mtime: Date.now() },
      ]);
      const result = await autoclean({ keep: "1" });
      expect(result.success).toBe(false);
      expect(result.message).toContain("Re-run with --yes");
      expect(result.data).toMatchObject({ wouldDelete: ["old"] });
      expect(existsSync(join(projectDir, "old.jsonl"))).toBe(true);
    });
    await named("previews with --dry-run and deletes nothing", async () => {
      const { projectDir } = await setup([
        { id: "old", mtime: Date.now() - 10_000 },
        { id: "new", mtime: Date.now() },
      ]);
      const result = await autoclean({ keep: "1", "dry-run": true });
      expect(result.success).toBe(true);
      expect(result.message).toContain("Would delete 1 session(s)");
      expect(result.message).toContain("Dry run: no files were deleted");
      expect(result.data).toMatchObject({ deleted: [], wouldDelete: ["old"] });
      expect(existsSync(join(projectDir, "old.jsonl"))).toBe(true);
    });
  });

  it("deletes the oldest transcripts beyond keep with --yes", async () => {
    const { projectDir } = await setup([
      { id: "oldest", mtime: Date.now() - 20_000 },
      { id: "middle", mtime: Date.now() - 10_000 },
      { id: "newest", mtime: Date.now() },
    ]);
    const result = await autoclean({ keep: "1", yes: true });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ kept: 1 });
    expect(new Set(result.data!.deleted as string[])).toEqual(new Set(["oldest", "middle"]));
    expect(existsSync(join(projectDir, "oldest.jsonl"))).toBe(false);
    expect(existsSync(join(projectDir, "middle.jsonl"))).toBe(false);
    expect(existsSync(join(projectDir, "newest.jsonl"))).toBe(true);
  });

  it("prunes deleted sessions from the names registry", async () => {
    const { home, projectDir } = await setup([
      { id: "old", mtime: Date.now() - 10_000 },
      { id: "new", mtime: Date.now() },
    ]);
    const namesPath = join(home, ".claude", "sessions", "names.json");
    await writeFile(namesPath, JSON.stringify({ old: "po", new: "keep-me" }));

    await autoclean({ keep: "1", yes: true });

    const names = JSON.parse(await readFile(namesPath, "utf8"));
    expect(names).toEqual({ new: "keep-me" });
    expect(existsSync(join(projectDir, "old.jsonl"))).toBe(false);
  });

  it("never deletes a transcript that lives outside the project dir", async () => {
    const { home, workdir, projectDir } = await setup([
      { id: "old", mtime: Date.now() - 10_000 },
      { id: "new", mtime: Date.now() },
    ]);
    // The oldest transcript of the same cwd, recorded under another project dir.
    const strayDir = join(home, ".claude", "projects", "stray-project");
    const stray = join(strayDir, "stray.jsonl");
    await mkdir(strayDir, { recursive: true });
    await writeFile(stray, JSON.stringify({ cwd: workdir, sessionId: "stray" }) + "\n");
    await utimes(stray, new Date(1000), new Date(1000));

    const result = await autoclean({ keep: "1", yes: true });
    expect(result.data!.deleted).toEqual(["old"]);
    expect(result.message).toContain("Skipped (outside project dir):");
    expect(existsSync(stray)).toBe(true);
    expect(existsSync(join(projectDir, "old.jsonl"))).toBe(false);
  });
});
