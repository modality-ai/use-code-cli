import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_DIFF_LINES, MAX_FILE_ROWS, readBashFileChanges } from "../bash-file-changes";
import { colorDiffHtml } from "../output/color-diff";
import { parseTranscript, type TranscriptTool } from "../transcript";
import { readTranscriptTail } from "../transcript-tail";
import { named } from "./named-cases";

/**
 * T7: files a Bash command changed (Claude Code's toolUseResult.bashEditDiff).
 * The fixture holds real recorded records (Claude Code 2.1.3xx) with every
 * path and line text replaced; hunk numbers, prefixes, flags and counts are
 * as recorded.
 */
interface Sample {
  label: string;
  tool_use_id: string;
  record: any;
}
const SAMPLES: Sample[] = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "bash-edit-diff.json"), "utf8"));
const sample = (label: string) => structuredClone(SAMPLES.find((s) => s.label === label)!);
const CWD = "/work/proj";

const toolUse = (id: string, name = "Bash", input: any = { command: "sed -i '' s/a/b/ src/x.ts", description: "Edit by sed" }) =>
  JSON.stringify({ type: "assistant", message: { id: `m-${id}`, content: [{ type: "tool_use", id, name, input }], stop_reason: "tool_use" } });
const toolResult = (id: string, record: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "user",
    cwd: CWD,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "done", is_error: false }] },
    toolUseResult: { stdout: "done", stderr: "", interrupted: false, isImage: false, noOutputExpected: false, ...(record !== undefined && { bashEditDiff: record }) },
    ...extra,
  });
const toolOf = (lines: string[], i = 0): TranscriptTool & Record<string, any> =>
  parseTranscript(lines).flatMap((e) => e.tools ?? [])[i] as any;
const bashTool = (record: unknown) => toolOf([toolUse("t1"), toolResult("t1", record)]);

/** The rendered diff lines (prefix + text) of one row's html, in order. */
function renderedLines(html: string): string[] {
  return [...html.matchAll(/<span class="diff-(add|remove|context)"[^>]*>([\s\S]*?)<\/span>/g)].map((m) => {
    const text = m[2]!.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
    return text.replace(/^\s*\d+ /, "");
  });
}

describe("T7 (1): one row per file, with the counts", () => {
  it("one row per file: what happened, its path under the cwd, and the lines counted", async () => {
    await named("three updated files: Updated, path relative to the cwd, +added -removed from the hunks", async () => {
      const s = sample("three files");
      const t = bashTool(s.record);
      expect(t.fileChanges!.rows).toEqual(
        s.record.files.map((f: any) => {
          const lines = f.hunks.flatMap((h: any) => h.lines);
          return {
            kind: "updated",
            path: f.filePath.replace(`${CWD}/`, ""),
            added: lines.filter((l: string) => l.startsWith("+")).length,
            removed: lines.filter((l: string) => l.startsWith("-")).length,
            diff: true,
          };
        }),
      );
      expect(t.fileChanges!.notShown).toBe(0);
    });
    await named("created and deleted files say so (per-file flag or the createdFiles/deletedFiles lists)", async () => {
      const rows = bashTool(sample("created+deleted+multi-hunk").record).fileChanges!.rows;
      expect(rows.map((r) => [r.kind, r.added, r.removed])).toEqual([
        ["deleted", 0, 47],
        ["created", 47, 0],
        ["updated", expect.any(Number), expect.any(Number)],
        ["updated", expect.any(Number), expect.any(Number)],
      ]);
      const viaList = sample("created from 0");
      delete viaList.record.files[0].created;
      expect(bashTool(viaList.record).fileChanges!.rows[0]!.kind).toBe("created");
    });
    await named("a path outside the cwd stays absolute; the cwd itself or a sibling prefix is not stripped", async () => {
      const s = sample("three files");
      s.record.files[0].filePath = "/elsewhere/a.ts";
      s.record.files[1].filePath = "/work/project-other/b.ts";
      const rows = bashTool(s.record).fileChanges!.rows;
      expect(rows.slice(0, 2).map((r) => r.path)).toEqual(["/elsewhere/a.ts", "/work/project-other/b.ts"]);
    });
    await named("the no-newline marker is not counted as a line", async () => {
      const s = sample("deleted, more>0, cap 200, no-newline");
      const withMarker = s.record.files.find((f: any) => f.hunks.some((h: any) => h.lines.some((l: string) => l.startsWith("\\"))));
      const row = bashTool(s.record).fileChanges!.rows.find((r) => `${CWD}/${r.path}` === withMarker.filePath)!;
      expect(row.removed).toBe(withMarker.hunks.flatMap((h: any) => h.lines).filter((l: string) => l.startsWith("-")).length);
    });
  });
});

describe("T7 (2): the diff is the Edit tool's diff", () => {
  it("each hunk is its own block, rendered as the Edit tool does, with the hunk's lines and numbers", async () => {
    await named("each hunk is its own colorDiffHtml block, with the hunk's real line numbers", async () => {
      const s = sample("created+deleted+multi-hunk");
      const t = bashTool(s.record);
      s.record.files.forEach((f: any, i: number) => {
        const html = t.fileDiffs![i]!;
        expect(html.match(/<pre class="color-diff">/g)!.length).toBe(f.hunks.length);
        const firstNumbers = [...html.matchAll(/<pre class="color-diff"><span [^>]*>\s*(\d+) /g)].map((m) => Number(m[1]));
        expect(firstNumbers).toEqual(f.hunks.map((h: any) => (h.lines[0].startsWith("+") ? h.newStart : Math.max(1, h.oldStart))));
      });
    });
    await named("the spans are exactly what the Edit renderer makes for the same change", async () => {
      const html = bashTool({ files: [{ filePath: `${CWD}/a.ts`, hunks: [{ oldStart: 12, oldLines: 2, newStart: 12, newLines: 2, lines: [" keep", "-old", "+new"] }] }], moreFiles: 0, changedFiles: [`${CWD}/a.ts`] }).fileDiffs![0];
      expect(html).toBe(colorDiffHtml("keep\nold\n", "keep\nnew\n", { lineNumbers: true, oldStartLine: 12, newStartLine: 12 }));
      expect(html).toContain('<span class="diff-remove" style="color:#d32f2f">  13 - old</span>');
      expect(html).toContain('<span class="diff-add" style="color:#388e3c">  13 + new</span>');
    });
    await named("on every recorded hunk, the rendered lines are the hunk's lines in order", async () => {
      let checked = 0;
      for (const s of SAMPLES) {
        const t = bashTool(s.record);
        if (!t.fileChanges) continue;
        (s.record.files ?? []).forEach((f: any, i: number) => {
          if (!f.hunks.length || !t.fileDiffs?.[i]) return;
          const expected = f.hunks.flatMap((h: any) => h.lines.filter((l: string) => !l.startsWith("\\")).map((l: string) => `${l[0]} ${l.slice(1)}`));
          expect(t.fileDiffs[i]).not.toContain("truncated for display");
          expect({ label: s.label, file: i, got: renderedLines(t.fileDiffs[i]!) }).toEqual({ label: s.label, file: i, got: expected });
          checked++;
        });
      }
      expect(checked).toBe(14);
    });
  });
});

describe("T7 (3, 4): counts always shipped, diffs fetched; more files and caps", () => {
  it("rows carry no diff text; the diff bodies are a separate field", () => {
    const t = bashTool(sample("created+deleted+multi-hunk").record);
    expect(JSON.stringify(t.fileChanges)).not.toContain("<");
    expect(JSON.stringify(t.fileChanges).length).toBeLessThan(600);
    expect(t.fileDiffs).toHaveLength(t.fileChanges!.rows.length);
  });

  it("files without hunks are listed without a diff, up to the cap", async () => {
    await named("moreFiles > 0: the changed files without hunks are listed up to the cap, the rest counted", async () => {
      const s = sample("deleted, more>0, cap 200, no-newline");
      const fc = bashTool(s.record).fileChanges!;
      expect(fc.rows).toHaveLength(MAX_FILE_ROWS);
      expect(fc.rows.slice(0, 5).every((r) => r.diff)).toBe(true);
      expect(fc.rows.slice(5).every((r) => !r.diff && r.kind === "deleted")).toBe(true);
      // 5 with hunks + 354 more = 359 changed; 50 listed.
      expect(fc.notShown).toBe(5 + 354 - MAX_FILE_ROWS);
    });
    await named("no files with hunks, only changedFiles: all listed, none expandable", async () => {
      const fc = bashTool(sample("no files, more 8").record).fileChanges!;
      expect(fc.rows).toHaveLength(8);
      expect(fc.rows.every((r) => r.kind === "created" && !r.diff && r.added === undefined)).toBe(true);
      expect(fc.notShown).toBe(0);
    });
    await named("changedLines gives counts for a file; a created file without hunks is listed without a diff", async () => {
      expect(bashTool(sample("changedLines").record).fileChanges!.rows[0]).toMatchObject({ kind: "deleted", added: 0, removed: 2 });
      const noHunks = sample("created no hunks, unscreened");
      const t = bashTool(noHunks.record);
      expect(t.fileChanges!.rows).toEqual([{ kind: "created", path: "src/file-8.log" }]);
      expect(t.fileDiffs).toEqual([null]);
    });
  });

  it("unavailable is said, not hidden", () => {
    expect(bashTool(sample("unavailable").record).fileChanges).toEqual({ rows: [], notShown: 0, unavailable: true });
  });

  it("a long diff is capped and says so", () => {
    const lines = Array.from({ length: MAX_DIFF_LINES + 300 }, (_, i) => `+l${i}`);
    const t = bashTool({ files: [{ filePath: `${CWD}/big.txt`, created: true, hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, lines }] }], moreFiles: 0, changedFiles: [`${CWD}/big.txt`] });
    expect(t.fileChanges!.rows[0]!.added).toBe(MAX_DIFF_LINES + 300);
    expect(t.fileDiffs![0]!.match(/class="diff-add"/g)!.length).toBe(MAX_DIFF_LINES);
    expect(t.fileDiffs![0]).toContain("… truncated for display (300 more diff lines in the raw transcript)");
  });
});

describe("T7 (5): nothing else changes, and bad shapes are ignored", () => {
  it("a result without the record, or of another tool, is exactly as before", async () => {
    await named("a Bash result without the record is exactly as before", async () => {
      const t = toolOf([toolUse("t1"), toolResult("t1", undefined)]);
      expect("fileChanges" in t).toBe(false);
      expect("fileDiffs" in t).toBe(false);
      expect(t.resultHtml).toContain("done");
    });
    await named("Edit, Write and Read with a stray record on their result line are unchanged", async () => {
      const rec = sample("three files").record;
      for (const [name, input] of [
        ["Edit", { file_path: "/nope/a.ts", old_string: "a", new_string: "b" }],
        ["Write", { file_path: "/nope/a.ts", content: "x" }],
        ["Read", { file_path: "/nope/a.ts" }],
      ] as const) {
        const withRec = toolOf([toolUse("t1", name, input), toolResult("t1", rec)]);
        const without = toolOf([toolUse("t1", name, input), toolResult("t1", undefined)]);
        expect(withRec).toEqual(without);
      }
    });
  });

  it("malformed or unknown shapes never throw and never show", () => {
    const bad: unknown[] = [
      "x", 7, null, [], {}, { files: "x" }, { files: [{ filePath: 1 }] }, { files: [{}], changedFiles: "x" },
      { files: [{ filePath: `${CWD}/a`, hunks: "x" }] },
      { changedFiles: [3, null] }, { moreFiles: 4 },
    ];
    for (const b of bad) {
      const t = bashTool(b);
      if (t.fileChanges) {
        // Only a usable file path makes a row.
        expect(t.fileChanges.rows.every((r) => typeof r.path === "string" && r.path.length > 0)).toBe(true);
      }
    }
    expect(bashTool({ files: [{ filePath: `${CWD}/a`, hunks: "x" }] }).fileChanges!.rows).toEqual([{ kind: "updated", path: "a" }]);
    expect(bashTool({ files: [{ filePath: `${CWD}/a`, hunks: [{ lines: [7, "+ok"] }, "x"] }] }).fileChanges!.rows[0]).toMatchObject({ added: 1, removed: 0, diff: true });
    for (const b of ["x", 7, null, [], {}, { files: "x" }, { moreFiles: 4 }, { changedFiles: [3, null] }]) {
      expect(readBashFileChanges(b)).toBeNull();
    }
  });

  it("two tool results on one line: the record cannot be placed, so it is ignored", () => {
    const line = JSON.stringify({
      type: "user",
      cwd: CWD,
      message: { content: [{ type: "tool_result", tool_use_id: "a", content: "x" }, { type: "tool_result", tool_use_id: "b", content: "y" }] },
      toolUseResult: { bashEditDiff: sample("three files").record },
    });
    const tools = parseTranscript([toolUse("a"), toolUse("b"), line]).flatMap((e) => e.tools ?? []) as any[];
    expect(tools.some((t) => t.fileChanges)).toBe(false);
  });
});

describe("T7 (6): live equals reload", () => {
  const dir = mkdtempSync(join(tmpdir(), "bash-file-changes-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("a fresh tail read and parseTranscript give the same file changes", () => {
    const path = join(dir, "t.jsonl");
    const lines = SAMPLES.flatMap((s) => [toolUse(s.tool_use_id), toolResult(s.tool_use_id, s.record)]);
    writeFileSync(path, lines.join("\n") + "\n");
    const pick = (es: any[]) => es.flatMap((e) => e.tools ?? []).map((t: any) => [t.id, t.fileChanges ?? null, t.fileDiffs ?? null]);
    expect(pick(readTranscriptTail(path).entries)).toEqual(pick(parseTranscript(lines)));
    expect(pick(parseTranscript(lines)).filter((x) => x[1]).length).toBe(SAMPLES.length);
  });
});

describe("T7 (7): everything is escaped", () => {
  it("HTML in a path or a line is text in the diff, and plain data in the rows", () => {
    const evil = `${CWD}/<img src=x onerror=alert(1)>.ts`;
    const t = bashTool({ files: [{ filePath: evil, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-<b>old</b>", "+<script>alert(1)</script>"] }] }], moreFiles: 0, changedFiles: [evil] });
    expect(t.fileChanges!.rows[0]!.path).toBe("<img src=x onerror=alert(1)>.ts");
    const html = t.fileDiffs![0]!;
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<img");
  });
});
