import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * The files Claude Code writes a command's output to while it runs:
 * `<tmp>/claude-<uid>/<project>/<session id>/tasks/<task id>.output`.
 */

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Claude Code's temp folder of one project. CLAUDE_CODE_TMPDIR is its own setting. */
const projectTemp = (project: string) => join(process.env.CLAUDE_CODE_TMPDIR || "/tmp", `claude-${process.getuid?.() ?? 0}`, project);

/**
 * The path, if it is a task file of this project: a normal file of this user,
 * with no link anywhere below the project's folder. (The folder holds links to
 * the transcripts of subagents.) The session id may be another one of the
 * project: after /clear, Claude Code keeps writing to the folder of the id its
 * process started with.
 */
export function taskFile(path: string, project: string): string | null {
  try {
    const tasks = dirname(path);
    const session = dirname(tasks);
    if (basename(tasks) !== "tasks" || !SESSION_ID.test(basename(session)) || !/^\w+\.output$/.test(basename(path))) return null;
    const real = join(realpathSync(projectTemp(project)), basename(session), "tasks", basename(path));
    if (realpathSync(path) !== real) return null;
    const stat = lstatSync(path);
    return stat.isFile() && stat.uid === (process.getuid?.() ?? stat.uid) ? real : null;
  } catch {
    return null;
  }
}

/** The file of a task the transcript names: in the session's own folder, else the only one of that name in the project. */
export function findTaskFile(taskId: string, project: string, sessionId: string): string | null {
  const root = projectTemp(project);
  const at = (session: string) => taskFile(join(root, session, "tasks", `${taskId}.output`), project);
  const own = at(sessionId);
  if (own) return own;
  try {
    const found = readdirSync(root).map(at).filter((path) => path !== null);
    return found.length === 1 ? found[0]! : null;
  } catch {
    return null;
  }
}

/** The most that is read at once: at first, and of what came since. */
export const OUTPUT_MAX_BYTES = 256 * 1024;
/** How far into a cut output a line may start for the text to begin there. */
const CUT_LINE_BYTES = 4096;
/** An escape code that never ends is output, not a code. */
const ESCAPE_MAX = 4096;

const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|[ -/]*[0-OQ-WYZ\\`-~])/g;
const OPEN_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*|[\]PX^_][^\x07\x1b]*\x1b?|[ -/]*)$/;
const CONTROLS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
/** Claude Code's own last line in a background command's file. */
const EXIT_NOTE = /\n?\[(?:exited with code (-?\d+)|killed)\]\n$/;

/** The exit code in a task file's last line, if Claude Code wrote one. */
export function exitNote(path: string | null): number | undefined {
  if (!path) return undefined;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const end = Buffer.alloc(64);
      const read = readSync(fd, end, 0, end.length, Math.max(0, fstatSync(fd).size - end.length));
      const code = EXIT_NOTE.exec(end.toString("utf8", 0, read))?.[1];
      return code === undefined ? undefined : Number(code);
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/**
 * Output as a person would see it: no colour codes, and of a line that was
 * written over (\r, progress bars) only the last version. `back` is how many
 * characters of the text given out before are no longer there.
 */
export class OutputCleaner {
  private held = "";
  /** Length of the unfinished last line as given out. */
  private line = 0;

  add(chunk: string): { text: string; back: number } {
    let raw = this.held + chunk;
    this.held = "";
    const open = OPEN_ESCAPE.exec(raw);
    if (open && raw.length - open.index <= ESCAPE_MAX) {
      this.held = raw.slice(open.index);
      raw = raw.slice(0, open.index);
    }
    // \r\n is a line end, so a \r that comes last waits for what follows.
    const returns = /\r+$/.exec(raw);
    if (returns) {
      this.held = returns[0] + this.held;
      raw = raw.slice(0, returns.index);
    }
    const lines = raw.replace(ESCAPES, "").replace(CONTROLS, "").replace(/\r+\n/g, "\n").split("\n");
    const back = lines[0]!.includes("\r") ? this.line : 0;
    const shown = lines.map((line) => line.slice(line.lastIndexOf("\r") + 1));
    this.line = shown.at(-1)!.length + (shown.length === 1 ? this.line - back : 0);
    return { text: shown.join("\n"), back };
  }
}

/**
 * Follows one output file. It stays open, so what a command wrote last can
 * still be read after Claude Code removed the file.
 */
export class OutputReader {
  private fd = -1;
  private ino = 0;
  private offset = 0;
  private decoder = new TextDecoder();
  private cleaner = new OutputCleaner();

  constructor(private readonly path: string) {}

  /** What is new since the last call; null when nothing is, or the file cannot be read. */
  read(): { text: string; back: number; cut: boolean; reset: boolean } | null {
    try {
      let reset = this.fd < 0;
      const now = statSync(this.path, { throwIfNoEntry: false });
      if (reset || (now && now.ino !== this.ino)) {
        this.close();
        this.fd = openSync(this.path, constants.O_RDONLY | constants.O_NOFOLLOW);
        this.ino = fstatSync(this.fd).ino;
        reset = true;
      }
      const stat = fstatSync(this.fd);
      if (!stat.isFile()) throw new Error("not a file");
      if (stat.size < this.offset || stat.size - this.offset > OUTPUT_MAX_BYTES) reset = true;
      if (!reset && stat.size === this.offset) return null;
      const start = reset ? Math.max(0, stat.size - OUTPUT_MAX_BYTES) : this.offset;
      const buffer = Buffer.alloc(stat.size - start);
      let bytes = buffer.subarray(0, readSync(this.fd, buffer, 0, buffer.length, start));
      this.offset = start + bytes.length;
      if (reset) {
        this.decoder = new TextDecoder();
        this.cleaner = new OutputCleaner();
        if (start > 0) bytes = bytes.subarray(textStart(bytes));
      }
      const text = this.decoder.decode(bytes, { stream: true }).replace(EXIT_NOTE, "");
      return { ...this.cleaner.add(text), cut: reset && start > 0, reset };
    } catch {
      this.close();
      return null;
    }
  }

  get open(): boolean {
    return this.fd >= 0;
  }

  close(): void {
    if (this.fd >= 0) closeSync(this.fd);
    this.fd = -1;
  }
}

/** Where a cut output begins: at a line, else at least at a whole character. */
function textStart(bytes: Uint8Array): number {
  const line = bytes.subarray(0, CUT_LINE_BYTES).indexOf(10) + 1;
  if (line > 0) return line;
  let at = 0;
  while (at < 4 && (bytes[at]! & 0xc0) === 0x80) at++;
  return at;
}
