import React from "react";

export interface OptimisticEntry {
  localId: string;
  text: string;
  baseCount: number;
  /** Newest transcript entry id at send time. Preferred over baseCount: the
   *  SSR tail is later replaced by the full transcript, which shifts indexes. */
  baseId?: number;
  status: "sending" | "sent" | "failed";
  /** The uploaded image sent with this message, if any. The server records its
   *  marker on the user turn, so reconciliation accepts marker rewriting for it. */
  imagePath?: string;
}

const STATUS_TEXT: Record<OptimisticEntry["status"], string> = {
  sending: "sending…",
  sent: "sent",
  failed: "⚠ failed",
};

/** One locally-submitted (not yet reconciled) user message in the transcript. */
export default function OptimisticEntryRow({
  entry: o,
  onRetry,
}: {
  entry: OptimisticEntry;
  onRetry: (localId: string) => void;
}) {
  const failed = o.status === "failed";
  const imageName = o.imagePath?.split("/").pop();
  return (
    <div
      className="mb-2 entry"
      data-role="user"
      data-optimistic={o.localId}
      data-status={o.status}
    >
      {/* Only the header dims while pending; the body keeps full contrast. */}
      <div
        className={
          "text-accent-collaboration relative font-semibold " +
          (failed ? "" : "opacity-60")
        }
      >
        ❯ You{" "}
        <span
          className={
            "ml-2 text-xs " +
            (failed ? "text-orange font-semibold" : "text-text-muted")
          }
        >
          {STATUS_TEXT[o.status]}
        </span>
      </div>
      <div className="entry-body pl-4 whitespace-pre-wrap">{o.text}</div>
      {imageName && (
        <img
          src={`/my/api/upload-list/${encodeURIComponent(imageName)}`}
          alt="Attached image"
          className="mt-1 ml-4 h-12 w-12 rounded-lg border border-border object-cover"
        />
      )}
      {failed && (
        <button
          type="button"
          className="text-accent-collaboration border-border mt-1 ml-4 inline-flex min-h-10 cursor-pointer items-center rounded-sm border px-3 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
          onClick={() => onRetry(o.localId)}
        >
          Retry
        </button>
      )}
    </div>
  );
}
