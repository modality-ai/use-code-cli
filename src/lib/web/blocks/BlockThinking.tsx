import { useCallback, useEffect, useState } from "react";
import { BlockFold, useLazyFold } from "./BlockFold";

/** A lazy fold for an entry's extracted <think> reasoning. Collapsed by
 *  default; its <pre> body mounts only on first open and, when the thinking
 *  content wasn't shipped in the initial payload, is fetched on demand. */
export default function BlockThinking({
  thinking,
  sessionName,
  entryId,
}: {
  thinking?: string;
  sessionName?: string;
  entryId?: number;
}) {
  const [content, setContent] = useState<string | undefined>(thinking);
  const canFetch = !!(entryId !== undefined && sessionName);
  const fetchThinking = useCallback(async () => {
    if (entryId === undefined || !sessionName) return;
    const r = await fetch(
      `/my/api/session/thinking?name=${encodeURIComponent(sessionName)}&index=${entryId}`
    );
    if (r.ok === false) throw new Error(`thinking fetch failed: ${r.status}`);
    const d = await r.json();
    if (d?.success) setContent(d.thinking);
  }, [entryId, sessionName]);
  const fold = useLazyFold(thinking !== undefined, canFetch, fetchThinking);
  const { setFetched } = fold;
  useEffect(() => {
    if (thinking !== undefined) {
      setContent(thinking);
      setFetched(true);
    }
  }, [thinking, setFetched]);
  return (
    <BlockFold label="Click to view thinking" entryId={entryId} fold={fold}>
      {(loading) => (
        <>
          {loading && (
            <div className="text-text-muted mt-1 text-xs">Loading…</div>
          )}
          {!loading && content !== undefined && (
            <pre className="mt-1 text-xs whitespace-pre-wrap">{content}</pre>
          )}
        </>
      )}
    </BlockFold>
  );
}
