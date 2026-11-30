import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { parseTranscript, type TranscriptEntry } from "./transcript";

/** Byte-level cursor for one transcript file. */
export interface TranscriptTailState {
  /** Byte offset just after the last completed line. */
  offset: number;
  /** Raw bytes of an incomplete trailing line; kept as bytes for UTF-8 safety. */
  pending: Buffer;
  /** Non-empty completed lines already parsed; restores file-wide entry ids. */
  lineCount: number;
  /** Device + inode identify the file; a change means it was rotated. */
  dev: number;
  ino: number;
}

interface TranscriptTailResult {
  entries: TranscriptEntry[];
  /** True when entries came from appended bytes rather than a full resync. */
  append: boolean;
  state: TranscriptTailState;
}

const emptyState = (): TranscriptTailState => ({
  offset: 0,
  pending: Buffer.alloc(0),
  lineCount: 0,
  dev: 0,
  ino: 0,
});

function parseCompleted(text: string, lineCount: number): { entries: TranscriptEntry[]; lines: number } {
  const lines = text.split("\n").filter(Boolean);
  const entries = parseTranscript(lines);
  if (lineCount > 0) {
    // parseTranscript ids are indices into `lines`; shift them to file-wide
    // indices so entries appended later keep the ids earlier reads returned.
    for (const entry of entries) {
      if (typeof entry.id === "number") entry.id += lineCount;
    }
  }
  return { entries, lines: lines.length };
}

function splitCompleted(bytes: Buffer): { text: string; pending: Buffer; consumed: number } {
  const lastNewline = bytes.lastIndexOf(10);
  if (lastNewline === -1) {
    return { text: "", pending: bytes, consumed: 0 };
  }
  return {
    text: bytes.subarray(0, lastNewline).toString("utf8"),
    pending: bytes.subarray(lastNewline + 1),
    consumed: lastNewline + 1,
  };
}

/**
 * Read a transcript incrementally. The first call (or any rotation/shrink)
 * parses the whole file; later calls read only bytes after the cached cursor.
 */
export function readTranscriptTail(path: string, state?: TranscriptTailState): TranscriptTailResult {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return { entries: [], append: false, state: emptyState() };
  }

  const needsResync =
    !state ||
    state.dev === 0 ||
    stat.dev !== state.dev ||
    stat.ino !== state.ino ||
    stat.size < state.offset + state.pending.length;

  if (needsResync) {
    const bytes = readFileSync(path);
    const { text, pending, consumed } = splitCompleted(bytes);
    const { entries, lines } = parseCompleted(text, 0);
    return {
      entries,
      append: false,
      state: { offset: consumed, pending: Buffer.from(pending), lineCount: lines, dev: stat.dev, ino: stat.ino },
    };
  }

  const start = state.offset + state.pending.length;
  const length = stat.size - start;
  let appended = Buffer.alloc(0);
  if (length > 0) {
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const n = readSync(fd, buf, read, length - read, start + read);
        if (n === 0) break; // file shrank between stat and read
        read += n;
      }
      appended = buf.subarray(0, read);
    } finally {
      closeSync(fd);
    }
  }

  const { text, pending, consumed } = splitCompleted(Buffer.concat([state.pending, appended]));
  const { entries, lines } = parseCompleted(text, state.lineCount);
  return {
    entries,
    append: true,
    state: {
      offset: state.offset + consumed,
      pending: Buffer.from(pending),
      lineCount: state.lineCount + lines,
      dev: stat.dev,
      ino: stat.ino,
    },
  };
}
