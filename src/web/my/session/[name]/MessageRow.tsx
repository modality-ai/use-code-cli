import type { ReactNode } from "react";
import { isHumanSender, type Sender } from "../../../../lib/message-sender";
import MdContent from "../../../../lib/ui/molecules/MdContent";

/**
 * One row of the conversation: shell, header, body and image. A message still
 * on its way and the recorded message it becomes both render through here, so
 * nothing moves when one replaces the other (message-row.test.tsx compares
 * them). A leaf, not a .client module, so both .client files can import it.
 */

/** The message's own words: markup when it has it, else the text as written. */
export function MessageBody({ html, text }: { html?: string; text?: string }) {
  if (html) return <MdContent html={html} className="entry-body md-content max-w-none pl-4" />;
  return text ? <div className="entry-body pl-4 whitespace-pre-wrap">{text}</div> : null;
}

/** The uploaded image a message was sent with, by its file name. */
export function MessageImage({ name }: { name?: string }) {
  if (!name) return null;
  return (
    <img
      src={`/my/api/upload-list/${encodeURIComponent(name)}`}
      alt="Attached image"
      className="mt-1 ml-4 h-12 w-12 rounded-lg border border-border object-contain"
    />
  );
}

export function MessageRow({
  role,
  sender,
  label,
  entryKey,
  pending,
  children,
}: {
  role: string;
  sender?: Sender;
  label: string;
  /** Stable row key, exposed for scroll anchoring when older rows mount. */
  entryKey?: string;
  /** Only on a row the transcript does not show yet. Such a row has no
   *  entryKey: the context bar counts only rows that do. */
  pending?: { id: string; status: string; failed: boolean; statusText: string };
  children?: ReactNode;
}) {
  // Peer messages, reports and notices are user-role too, but never "You":
  // a muted header and a quiet rule keep them apart, body in full.
  const fromOther = role === "user" && !isHumanSender(sender);
  const tone = fromOther
    ? "text-text-muted text-sm wrap-break-word"
    : role === "user"
      ? "text-accent-collaboration"
      : role === "system"
        ? "text-text-muted italic"
        : "text-text-primary";
  return (
    <div
      className={"entry mb-2" + (fromOther ? " border-l-2 border-border pl-2 text-text-muted" : "")}
      data-role={role}
      data-sender={role === "user" ? sender?.kind || "human" : undefined}
      data-entry-key={entryKey}
      data-optimistic={pending?.id}
      data-status={pending?.status}
    >
      {/* Only the header dims while pending; the body keeps full contrast. */}
      <div className={`relative font-semibold ${tone}${pending && !pending.failed ? " opacity-60" : ""}`}>
        {label}
        {pending && (
          <span
            data-pending-extra=""
            className={"ml-2 text-xs " + (pending.failed ? "text-orange font-semibold" : "text-text-muted")}
          >
            {" " + pending.statusText}
          </span>
        )}
      </div>
      {children}
    </div>
  );
}
