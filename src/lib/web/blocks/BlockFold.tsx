import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { normalizeText } from "../../output/format";
import { prettyJson, tryPrettyJson } from "../../output/json";
import { metadataKeysFor } from "../tool-label-meta";

export interface ToolBlockProps {
  tool: any;
  sessionName?: string;
}

/** Shared lazy-fetch state for a fold: mounts its body on first open and
 *  fetches on demand when the payload wasn't shipped initially. */
export function useLazyFold(
  initialFetched: boolean,
  canFetch: boolean,
  doFetch: () => Promise<void>
) {
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [fetched, setFetched] = useState(initialFetched);
  const fetchingRef = useRef(false);
  const run = useCallback(async () => {
    if (!canFetch) {
      setFetched(true);
      return true;
    }
    if (fetchingRef.current) return false;
    fetchingRef.current = true;
    setLoading(true);
    let ok = false;
    try {
      await doFetch();
      ok = true;
    } catch {
      // ignore; keep empty
    } finally {
      setLoading(false);
      fetchingRef.current = false;
    }
    return ok;
  }, [canFetch, doFetch]);
  const onToggle = useCallback(
    async (ev: any) => {
      if (!ev.currentTarget.open) return;
      setLoaded(true);
      if (fetched) return;
      if (!canFetch) {
        setFetched(true);
        return;
      }
      const ok = await run();
      if (ok) setFetched(true);
    },
    [fetched, canFetch, run]
  );
  const refetch = useCallback(async () => {
    if (loading || !canFetch) return;
    await run();
  }, [loading, canFetch, run]);
  return { loaded, loading, fetched, canFetch, setFetched, onToggle, refetch };
}

export type FoldState = ReturnType<typeof useLazyFold>;

export function dynLabelText(dynLabel?: string | null): string {
  return normalizeText(dynLabel);
}

export function blockLabel(label: string, dynLabel?: string | null): string {
  const detail = dynLabelText(dynLabel);
  return detail ? `${label} (${detail})` : label;
}

/** The details/summary shell every block shares: identical classes, a body
 *  that mounts on first open, and a refetch button once the payload is ready. */
export function BlockFold({
  label,
  dynLabel,
  entryId,
  fold,
  children,
}: {
  label: string;
  dynLabel?: string | null;
  entryId?: number;
  fold: FoldState;
  children: (loading: boolean) => ReactNode;
}) {
  const detail = dynLabelText(dynLabel);
  return (
    <details
      className="border-border mt-1 rounded-sm border p-2 pl-4"
      data-entry-id={entryId}
      onToggle={fold.onToggle}
    >
      <summary>
        {label}
        {detail && (
          <span className="text-text-muted font-normal"> ({detail})</span>
        )}
      </summary>
      {fold.loaded && (
        <>
          {fold.fetched && fold.canFetch && (
            <button
              type="button"
              onClick={fold.refetch}
              disabled={fold.loading}
              className="text-text-muted border-border mt-1 cursor-pointer rounded-sm border px-2 py-0.5 text-xs disabled:cursor-not-allowed disabled:opacity-50"
            >
              {fold.loading ? "Updating…" : "Update"}
            </button>
          )}
          {children(fold.loading)}
        </>
      )}
    </details>
  );
}

export function toolPath(input: any): string {
  return normalizeText(input?.file_path) || normalizeText(input?.path);
}

/** Metadata-only input (label keys for the matched tool) is not a complete payload.
 *  Any other input key (or a result) means local data is ready. */
function hasCompleteToolPayload(tool: any): boolean {
  if (tool?.result || tool?.resultHtml) return true;
  const input = tool?.input;
  if (!input) return false;
  if (typeof input !== "object") return true;
  const metadataKeys = metadataKeysFor(tool?.name);
  return Object.keys(input).some((key) => !metadataKeys.includes(key));
}

/** Tool state and on-demand result loading, shared by every tool block. */
export function useToolBlock(tool: any, sessionName?: string) {
  const [input, setInput] = useState<any>(tool.input);
  const [result, setResult] = useState<string | undefined>(tool.result);
  const [resultHtml, setResultHtml] = useState<string | undefined>(
    tool.resultHtml
  );
  const [fileDiffs, setFileDiffs] = useState<(string | null)[] | undefined>(
    tool.fileDiffs
  );
  const canFetch = !!(tool.id && sessionName);
  const fetchResult = useCallback(async () => {
    if (!tool.id || !sessionName) return;
    const r = await fetch(
      `/my/api/session/tool-result?name=${encodeURIComponent(sessionName)}&toolId=${encodeURIComponent(tool.id)}`
    );
    if (r.ok === false) throw new Error(`tool result fetch failed: ${r.status}`);
    const d = await r.json();
    if (d?.success) {
      setInput(d.input);
      setResult(d.result);
      setResultHtml(d.resultHtml);
      setFileDiffs(Array.isArray(d.fileDiffs) ? d.fileDiffs : undefined);
    }
  }, [tool.id, sessionName]);
  const completePayload = hasCompleteToolPayload(tool);
  const fold = useLazyFold(completePayload, canFetch, fetchResult);
  const { setFetched } = fold;
  useEffect(() => {
    if (completePayload) setFetched(true);
  }, [completePayload, setFetched]);
  return { fold, input, result, resultHtml, fileDiffs, fetchResult, canFetch };
}

export function ToolBody({
  input,
  result,
  resultHtml,
  loading,
}: {
  input: any;
  result?: string;
  resultHtml?: string;
  loading: boolean;
}) {
  const pretty = result ? tryPrettyJson(result) : null;
  return (
    <>
      <pre className="mt-1 text-xs whitespace-pre-wrap">
        {input != null ? prettyJson(input) : ""}
      </pre>
      {loading && (
        <div className="text-text-muted mt-1 text-xs">Loading…</div>
      )}
      {!loading &&
        (resultHtml ? (
          <div
            className="lazy-body max-h-96 overflow-y-auto"
            dangerouslySetInnerHTML={{ __html: resultHtml }}
          />
        ) : result ? (
          <pre
            className={
              (pretty ? "json " : "") + "mt-1 text-xs whitespace-pre-wrap"
            }
          >
            {pretty ?? String(result)}
          </pre>
        ) : null)}
    </>
  );
}

export function DiffBody({
  resultHtml,
  loading,
}: {
  resultHtml?: string;
  loading: boolean;
}) {
  return (
    <>
      {loading && (
        <div className="text-text-muted mt-1 text-xs">Loading…</div>
      )}
      {!loading &&
        (resultHtml ? (
          // Server renderers escape/sanitize transcript text before producing
          // resultHtml; keep those guarantees when changing them.
          <div
            className="lazy-body max-h-96 overflow-y-auto"
            dangerouslySetInnerHTML={{ __html: resultHtml }}
          />
        ) : null)}
    </>
  );
}
