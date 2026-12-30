/**
 * The web terminal of a pty job: /my/terminal/<jobId> (TerminalApp, behind the
 * /my auth). The one place the path is built; null when there is no job.
 */
export function terminalHref(jobId: string | null | undefined): string | null {
  const id = typeof jobId === "string" ? jobId.trim() : "";
  return id ? `/my/terminal/${encodeURIComponent(id)}` : null;
}
