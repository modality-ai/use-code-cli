/**
 * The one contract for the chat status line: `ChatInput` decides how a status
 * reads (plain info, or an error with a warning glyph), so producers never
 * hand-format the error prefix themselves.
 */

const ERROR_PREFIX = "error: ";

/** An error status. `ChatInput` strips the prefix and renders it as an error. */
export function errorStatus(message: unknown): string {
  return ERROR_PREFIX + String(message ?? "failed");
}

/** Split a status into its error message (when it is one) and whether it is. */
export function parseStatus(status: string): { isError: boolean; message: string } {
  const text = status.trim();
  const lower = text.toLowerCase();
  // A bare "error:" (or "error: ") is an error with nothing to show.
  if (lower === "error:" || lower.startsWith(ERROR_PREFIX)) {
    const rest = lower === "error:" ? "" : text.slice(ERROR_PREFIX.length);
    return { isError: true, message: rest.trim() || "failed" };
  }
  return { isError: false, message: status };
}
