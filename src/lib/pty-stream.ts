/**
 * First byte of the web exec response body. Bun.serve only terminates the
 * response header block (Date, Transfer-Encoding, blank line) when the body
 * produces its first chunk, so a silent command would otherwise hide X-Job-Id
 * until it exits and the client would start polling too late.
 *
 * The sentinel is stripped by the client and never reaches the raw log.
 */
export const PTY_STREAM_SENTINEL = 0;

/** Strip the leading sentinel byte from the first decoded chunk. */
export function stripPtyStreamSentinel(text: string): string {
  return text.startsWith("\u0000") ? text.slice(1) : text;
}
