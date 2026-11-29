type Mode = "none" | "raw" | "jsonl";
let mode: Mode = "none";

export function setProjectRunStreamMode(m: Mode): void {
  mode = m;
}

export function getProjectRunStreamMode(): Mode {
  return mode;
}

export async function consumeStreamToWriter(
  stream: ReadableStream<Uint8Array>,
  writer: { write(chunk: Uint8Array): void },
): Promise<void> {
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) writer.write(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}
