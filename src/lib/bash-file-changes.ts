import { colorChangesHtml, type DiffChange } from "./output/color-diff";

/**
 * Files a Bash command changed, from Claude Code's `toolUseResult.bashEditDiff`
 * on the tool_result line (Claude Code shows them as "Updated <file> +1 -1").
 *
 * Recorded shapes (Claude Code 2.1.3xx, 869 records surveyed):
 *   { files: [{ filePath, hunks: [{ oldStart, oldLines, newStart, newLines, lines }], created?, deleted? }],
 *     moreFiles, changedFiles, createdFiles?, deletedFiles?, changedLines?: [{ added, removed }], screened? }
 * `files` holds at most 5 entries with hunks; `changedFiles` lists every
 * changed path (capped at 200); `moreFiles` is the true count beyond `files`;
 * `changedLines`, when present, runs parallel to `changedFiles`. One record
 * was `{ files: [], moreFiles: 0, unavailable: true }`.
 */

type FileChangeKind = "updated" | "created" | "deleted";

/** One row of the always-visible list: small, kept in every payload. */
export interface FileChangeRow {
  kind: FileChangeKind;
  /** Relative to the session's cwd when inside it, else the absolute path. */
  path: string;
  added?: number;
  removed?: number;
  /** True when the row has a diff body (fetched lazily with the tool result). */
  diff?: boolean;
}

export interface FileChanges {
  rows: FileChangeRow[];
  /** Changed files not listed. */
  notShown: number;
  /** Claude Code recorded that it could not compute the changes. */
  unavailable?: boolean;
}

/** Rows listed at most; the rest are counted in notShown. */
export const MAX_FILE_ROWS = 50;
/** Diff lines rendered at most across one command's files. */
export const MAX_DIFF_LINES = 2000;

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const count = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x !== "") : []);

interface Hunk {
  oldStart: number;
  newStart: number;
  lines: string[];
}

function hunksOf(v: unknown): Hunk[] {
  if (!Array.isArray(v)) return [];
  const out: Hunk[] = [];
  for (const h of v) {
    if (!isObj(h) || !Array.isArray(h.lines)) continue;
    const lines = h.lines.filter((l: unknown): l is string => typeof l === "string");
    out.push({ oldStart: count(h.oldStart) ?? 1, newStart: count(h.newStart) ?? 1, lines });
  }
  return out;
}

/** Changed lines only: a "\ No newline at end of file" marker is no line. */
function tally(hunks: Hunk[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const h of hunks) {
    for (const l of h.lines) {
      if (l.startsWith("+")) added++;
      else if (l.startsWith("-")) removed++;
    }
  }
  return { added, removed };
}

function displayPath(path: string, cwd?: string): string {
  if (cwd) {
    const base = cwd.endsWith("/") ? cwd : cwd + "/";
    if (path.startsWith(base) && path.length > base.length) return path.slice(base.length);
  }
  return path;
}

/**
 * One hunk through the Edit tool's renderer, line for line as recorded: the
 * same colours, numbering (the hunk's own start lines) and escaping, without
 * re-diffing (which would realign some hunks differently from the record).
 */
function hunkHtml(h: Hunk, lines: string[]): string {
  const changes: DiffChange[] = [];
  for (const l of lines) {
    const type = l.startsWith("+") ? "added" : l.startsWith("-") ? "removed" : l.startsWith(" ") || l === "" ? "context" : null;
    if (!type) continue; // "\ No newline at end of file" and anything unknown
    const last = changes.at(-1);
    const lastType = last ? (last.added ? "added" : last.removed ? "removed" : "context") : null;
    if (last && lastType === type) last.lines!.push(l.slice(1));
    else changes.push({ value: "", lines: [l.slice(1)], ...(type === "added" && { added: true }), ...(type === "removed" && { removed: true }) });
  }
  // A created file's hunk starts at old line 0; its first line is line 1.
  return colorChangesHtml(changes, {
    lineNumbers: true,
    oldStartLine: Math.max(1, h.oldStart),
    newStartLine: Math.max(1, h.newStart),
  });
}

const HUNK_GAP = `<div class="diff-hunk-gap text-text-muted text-xs" aria-hidden="true">⋯</div>`;

/**
 * The rows (always shipped) and the per-row diff bodies (shipped only with
 * the tool result, like resultHtml). Null for anything that is not a
 * recognisable record: an unknown shape never reaches the page.
 */
export function readBashFileChanges(
  record: unknown,
  cwd?: string,
): { changes: FileChanges; diffs: (string | null)[] } | null {
  try {
    if (!isObj(record)) return null;
    const files = Array.isArray(record.files) ? record.files.filter((f: unknown) => isObj(f) && typeof f.filePath === "string" && f.filePath) : [];
    const changed = strings(record.changedFiles);
    const created = new Set(strings(record.createdFiles));
    const deleted = new Set(strings(record.deletedFiles));
    const lineCounts = Array.isArray(record.changedLines) ? record.changedLines : [];
    const more = count(record.moreFiles) ?? 0;
    const unavailable = record.unavailable === true;
    if (!files.length && !changed.length && !unavailable) return null;

    const kindOf = (path: string, f?: Record<string, any>): FileChangeKind =>
      f?.created === true || created.has(path) ? "created" : f?.deleted === true || deleted.has(path) ? "deleted" : "updated";
    const countsAt = (path: string): { added?: number; removed?: number } => {
      const c = lineCounts[changed.indexOf(path)];
      const added = isObj(c) ? count(c.added) : undefined;
      const removed = isObj(c) ? count(c.removed) : undefined;
      return added !== undefined && removed !== undefined ? { added, removed } : {};
    };

    const rows: FileChangeRow[] = [];
    const diffs: (string | null)[] = [];
    const listed = new Set<string>();
    let budget = MAX_DIFF_LINES;
    for (const f of files) {
      if (rows.length >= MAX_FILE_ROWS) break;
      const path: string = f.filePath;
      if (listed.has(path)) continue;
      listed.add(path);
      const hunks = hunksOf(f.hunks);
      const totals = hunks.length ? tally(hunks) : countsAt(path);
      rows.push({ kind: kindOf(path, f), path: displayPath(path, cwd), ...totals, ...(hunks.length && { diff: true }) });
      if (!hunks.length) {
        diffs.push(null);
        continue;
      }
      const parts: string[] = [];
      let cut = 0;
      for (const h of hunks) {
        if (budget <= 0) {
          cut += h.lines.length;
          continue;
        }
        const shown = h.lines.slice(0, budget);
        cut += h.lines.length - shown.length;
        budget -= shown.length;
        parts.push(hunkHtml(h, shown));
      }
      let html = parts.join(HUNK_GAP);
      if (cut > 0) {
        html += `<div class="text-text-muted text-xs">… truncated for display (${cut.toLocaleString()} more diff lines in the raw transcript)</div>`;
      }
      diffs.push(html);
    }
    // Changed files without hunks are listed too, as far as the cap allows.
    for (const path of changed) {
      if (rows.length >= MAX_FILE_ROWS) break;
      if (listed.has(path)) continue;
      listed.add(path);
      rows.push({ kind: kindOf(path), path: displayPath(path, cwd), ...countsAt(path) });
      diffs.push(null);
    }
    const total = Math.max(files.length + more, changed.length, rows.length);
    return { changes: { rows, notShown: total - rows.length, ...(unavailable && { unavailable }) }, diffs };
  } catch {
    return null;
  }
}
