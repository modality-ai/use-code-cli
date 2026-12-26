import { useEffect } from "react";
import type { FileChangeRow, FileChanges } from "../../bash-file-changes";
import { useLazyFold } from "./BlockFold";

const VERB: Record<FileChangeRow["kind"], string> = {
  updated: "Updated",
  created: "Created",
  deleted: "Deleted",
};

/** `index` is the row's place in the shipped list, which the diffs are aligned to. */
type ValidChanges = Omit<FileChanges, "rows"> & { rows: { row: FileChangeRow; index: number }[] };

/** A shipped value is trusted only in the recorded shape: anything else shows nothing. */
function validChanges(v: unknown): ValidChanges | null {
  const c = v as FileChanges | null;
  if (!c || typeof c !== "object" || !Array.isArray(c.rows)) return null;
  const rows = c.rows
    .map((row, index) => ({ row, index }))
    .filter(({ row: r }) => r && typeof r === "object" && typeof r.path === "string" && r.kind in VERB);
  const notShown = typeof c.notShown === "number" && c.notShown > 0 ? c.notShown : 0;
  if (!rows.length && !notShown && c.unavailable !== true) return null;
  return { rows, notShown, ...(c.unavailable === true && { unavailable: true }) };
}

function Counts({ row }: { row: FileChangeRow }) {
  if (typeof row.added !== "number" || typeof row.removed !== "number") return null;
  return (
    <span className="shrink-0 tabular-nums">
      <span style={{ color: "#388e3c" }}>+{row.added}</span>{" "}
      <span style={{ color: "#d32f2f" }}>-{row.removed}</span>
    </span>
  );
}

function RowLabel({ row }: { row: FileChangeRow }) {
  return (
    <span className="inline-flex max-w-full min-w-0 gap-2 align-top">
      <span className="shrink-0">{VERB[row.kind]}</span>{" "}
      <span className="min-w-0 break-all" title={row.path}>{row.path}</span>{" "}
      <Counts row={row} />
    </span>
  );
}

/**
 * The files a Bash command changed, below its fold, always visible (the rows
 * ship in every payload). A row with hunks opens to its diff, fetched with the
 * tool result on first open like every other fold body.
 */
export function FileChangeList({
  changes,
  diffs,
  fetchDiffs,
  canFetch,
}: {
  changes: unknown;
  diffs?: (string | null)[];
  fetchDiffs: () => Promise<void>;
  canFetch: boolean;
}) {
  const valid = validChanges(changes);
  const fold = useLazyFold(!!diffs, canFetch, fetchDiffs);
  const { setFetched } = fold;
  useEffect(() => {
    if (diffs) setFetched(true);
  }, [diffs, setFetched]);
  if (!valid) return null;
  return (
    <div className="mt-1 min-w-0 text-xs" data-file-changes>
      {valid.rows.map(({ row, index }) =>
        row.diff ? (
          <details key={index} className="border-border mt-1 min-w-0 rounded-sm border px-2 py-1" onToggle={fold.onToggle}>
            <summary className="min-w-0 cursor-pointer">
              <RowLabel row={row} />
            </summary>
            {fold.loaded &&
              (fold.loading ? (
                <div className="text-text-muted mt-1">Loading…</div>
              ) : diffs?.[index] ? (
                // The server escapes every path and line (colorDiffHtml).
                <div
                  className="lazy-body max-h-96 overflow-auto"
                  dangerouslySetInnerHTML={{ __html: diffs[index]! }}
                />
              ) : (
                <div className="text-text-muted mt-1">The diff could not be loaded</div>
              ))}
          </details>
        ) : (
          <div key={index} className="mt-1 min-w-0 px-2 py-1">
            <RowLabel row={row} />
          </div>
        ),
      )}
      {valid.notShown > 0 && (
        <div className="text-text-muted mt-1 px-2">
          {valid.notShown.toLocaleString()} more {valid.notShown === 1 ? "file" : "files"} changed, not shown
        </div>
      )}
      {valid.unavailable && (
        <div className="text-text-muted mt-1 px-2">The changed files were not recorded for this command</div>
      )}
    </div>
  );
}
