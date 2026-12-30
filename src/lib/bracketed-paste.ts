/** Terminal bracketed paste, as Claude Code's input box receives it. */

/**
 * Claude Code treats a paste as finished only after 100 ms without more input
 * (PASTE_COMPLETION_TIMEOUT_MS in its usePasteHandler); input inside that
 * window joins the paste (an Enter becomes a newline, a second paste merges
 * with the first). The margin covers PTY and event-loop jitter.
 */
export const PASTE_SETTLE_MS = 300;

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";
/** Control characters other than tab and newline; ESC would let the text end the paste early. */
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f]/g;

/** `text` as one bracketed paste, with the control characters that could break out of it removed. */
export const bracketedPaste = (text: string): string =>
  `${BRACKETED_PASTE_START}${text.replace(CONTROL_CHARS, "")}${BRACKETED_PASTE_END}`;
