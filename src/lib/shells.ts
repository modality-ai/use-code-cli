/**
 * The shells of one session (phase 25): the types that the server and the page
 * share. Leaf module: no imports, so the page pulls in no server code.
 */

/** `unknown`: from before a /clear, and nothing proves that it runs or that it ended. */
export type ShellState = "running" | "finished" | "failed" | "stopped" | "unknown";

export interface ShellInfo {
  /** The tool call's id (toolUseId). The page names a shell by this, never by a path. */
  id: string;
  command: string;
  description?: string;
  background: boolean;
  /** ms since 1970, from the transcript. */
  startedAt: number;
  state: ShellState;
  exitCode?: number;
  endedAt?: number;
  /** Its live output can be read now. */
  readable: boolean;
  /** The user's Stop works on it now: it is "running" until all of it is gone, whatever Claude Code says. */
  stopping?: true;
  /** The Stop is over, and this many of its processes still run: it has not stopped. */
  left?: number;
}

export const leftText = (left: number) => `${left} of its processes still ${left === 1 ? "runs" : "run"}.`;

/** In the session page's event stream: once on connect and on every change. */
export interface ShellsMessage {
  type: "shells";
  shells: ShellInfo[];
}

/** The messages of GET /my/api/session/shell?name=<session>&id=<toolUseId>. */
export type ShellOutputMessage =
  /**
   * `reset`: replace everything shown; else append. `cut`: earlier output was
   * left out. `back`: first take this many characters off the end of what is
   * shown: a progress bar wrote over its line.
   */
  | { type: "output"; text: string; cut: boolean; reset: boolean; back?: number }
  /** The last message. `result`: the transcript's text, when the file is gone. */
  | { type: "end"; shell: ShellInfo; result?: string }
  /** The file cannot be found or read. */
  | { type: "unreadable" };
