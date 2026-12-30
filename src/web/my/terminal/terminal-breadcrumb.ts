import type { BreadcrumbItem } from "../../../lib/ui/molecules/Breadcrumb";
import type { TerminalOwner } from "./terminal-owner";

/** Why the terminal page has no terminal to show; the stream is never opened then. */
export type TerminalNotice =
  /** The session exists but does not run inside a pty job. */
  | { kind: "no-pty"; name: string; sessionId: string; online: boolean }
  /** The target names no session, or more than one. */
  | { kind: "error"; message: string };

/** The sentence the page shows for a notice. */
export function terminalNoticeText(notice: TerminalNotice): string {
  if (notice.kind === "error") return notice.message;
  if (!notice.online) return `${notice.name} isn't running, so it has no web terminal.`;
  return `${notice.name} isn't running in a web terminal. It was started in a normal terminal, so it can't be opened here.`;
}

/**
 * The terminal page's trail:
 * Home · Sessions · ⟨owner⟩ · Terminal, or Home · Sessions · Terminal when no
 * session owns the job. The owner links to its chat and is middle-truncated.
 */
export function terminalCrumbs(owner?: TerminalOwner | null): BreadcrumbItem[] {
  const items: BreadcrumbItem[] = [
    { label: "Home", href: "/" },
    { label: "Sessions", href: "/my/sessions" },
  ];
  if (owner?.sessionId) {
    items.push({
      label: owner.name || owner.sessionId,
      href: "/my/session/" + encodeURIComponent(owner.sessionId),
      truncate: true,
    });
  }
  items.push({ label: "Terminal" });
  return items;
}

/**
 * The label another page's Back chip shows for this page: never a raw path.
 * "Terminal · ⟨owner⟩" names whose terminal it was; plain "Terminal" otherwise.
 */
export function terminalLabel(owner?: TerminalOwner | null): string {
  const name = String(owner?.name || "").trim();
  return name ? `Terminal · ${name}` : "Terminal";
}

/**
 * This page's return-point key: path + search, exactly as the app shell keys
 * a page (runner/server.ts pageLocation: the ajax `--r` cache-buster removed,
 * the query re-serialized only when that param was there). A parity test
 * pins this to pageLocation.
 */
export function terminalLocation(href: string | null | undefined, jobId: string): string {
  const fallback = "/my/terminal/" + encodeURIComponent(jobId);
  if (!href) return fallback;
  try {
    const url = new URL(href, "http://localhost");
    if (url.searchParams.has("--r")) url.searchParams.delete("--r");
    return url.pathname + url.search;
  } catch {
    return fallback;
  }
}
