import React from "react";
import { senderLabel } from "../../../../lib/message-sender";
import { MessageBody, MessageImage, MessageRow } from "./MessageRow";

export interface OptimisticEntry {
  localId: string;
  /** The UUID posted with this send, and again with every Retry of it. The
   *  transcript entry of a socket send carries it back. */
  sendId: string;
  /** How the server said it went; absent until it answers. "sent" and "held"
   *  went over the socket, so only an entry with this sendId is its message. */
  outcome?: "terminal" | "sent" | "held" | "unsubmitted";
  /** A held send: what the queue last said. "queued" is seen, not assumed: only
   *  then does leaving the queue mean it was delivered. */
  queue?: "queued" | "failed" | "unsubmitted" | "discarded";
  /** Sent 30s ago or more, and the transcript still does not show it. */
  overdue?: "message" | "command";
  /** A typed send: its message is recorded at this transcript line or later. */
  afterLine?: number;
  /** The transcript (session id) that afterLine and baseId count in. */
  transcript?: string;
  /** The transcript shows what is probably this message, but the server has not
   *  said yet how it went. Not rendered; shown again if it went another way. */
  hidden?: boolean;
  text: string;
  baseCount: number;
  /** Newest transcript entry id at send time. Preferred over baseCount: the
   *  SSR tail is later replaced by the full transcript, which shifts indexes. */
  baseId?: number;
  status: "sending" | "sent" | "failed";
  /** The uploaded image sent with this message, if any. */
  imagePath?: string;
}

/** Held, and it will not be delivered: discarded, or the delivery gave up. */
export const isNotDelivered = (o: OptimisticEntry): boolean =>
  o.status === "sent" && o.outcome === "held" && (o.queue === "failed" || o.queue === "discarded");

/** Typed, at once or from the queue, but Enter was not accepted. */
const isUnsubmitted = (o: OptimisticEntry): boolean => o.outcome === "unsubmitted" || (o.outcome === "held" && o.queue === "unsubmitted");

function statusText(o: OptimisticEntry): string {
  if (o.status === "sending") return "sending…";
  if (o.status === "failed" || isUnsubmitted(o)) return "⚠ failed";
  if (isNotDelivered(o)) return "⚠ not delivered";
  return o.outcome === "held" ? "queued" : "sent";
}

/** The one short line under a row that needs explaining. */
function noteOf(o: OptimisticEntry): string | null {
  if (isUnsubmitted(o))
    return "Typed into the terminal, but Enter was not accepted. Press Enter there.";
  if (o.overdue === "command") return "Sent. A command may leave nothing in the transcript.";
  if (o.overdue) return "Sent, not shown in the transcript yet.";
  return null;
}

const BUTTON =
  "text-accent-collaboration border-border mt-1 ml-4 inline-flex min-h-10 cursor-pointer items-center rounded-sm border px-3 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-collaboration focus-visible:ring-offset-2 focus-visible:ring-offset-surface";

/** One locally-submitted (not yet reconciled) user message in the transcript. */
export default function OptimisticEntryRow({
  entry: o,
  onRetry,
  onDismiss,
}: {
  entry: OptimisticEntry;
  onRetry: (localId: string) => void;
  onDismiss: (localId: string) => void;
}) {
  const notDelivered = isNotDelivered(o);
  const failed = o.status === "failed" || notDelivered || isUnsubmitted(o);
  const note = noteOf(o);
  // The text already sits in the terminal's input box: sending it again would
  // double it there.
  const unsubmitted = isUnsubmitted(o);
  return (
    <MessageRow
      role="user"
      label={senderLabel()}
      pending={{ id: o.localId, status: o.status, failed, statusText: statusText(o) }}
    >
      <MessageBody text={o.text} />
      <MessageImage name={o.imagePath?.split("/").pop()} />
      {note && (
        <div data-pending-extra="" className="text-text-muted mt-1 pl-4 text-xs">
          {note}
        </div>
      )}
      {failed && !unsubmitted && (
        <button type="button" className={BUTTON} onClick={() => onRetry(o.localId)}>
          Retry
        </button>
      )}
      {(notDelivered || unsubmitted || o.overdue) && (
        <button type="button" className={BUTTON} onClick={() => onDismiss(o.localId)}>
          Dismiss
        </button>
      )}
    </MessageRow>
  );
}
