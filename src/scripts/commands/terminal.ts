import { z } from "zod";
import { isJsonMode, type CLICommand } from "modality-cli-kit";
import { createRequire } from "node:module";
import { defaultLayout, SCREEN_INDEX } from "../../lib/layout/default-layout";
import { renderLayoutText } from "../../lib/layout/preview";

/**
 * `terminal capture` - render the default layout's screens through a real
 * headless terminal at a given size and print the decoded frame.
 *
 * The layout preview is text with no colour, but it goes through xterm's
 * parser exactly like a PTY frame would, so what is printed is what a
 * terminal would actually display at that width and height (wrapping and
 * truncation included) - a screenshot of the layout data for both screens
 * and both widths in one command.
 */

const TerminalArgsSchema = z.object({
  subcommand: z.enum(["capture"]).describe("capture"),
  screen: z.string().optional().describe("session | sessions (default: both)"),
  cols: z.coerce.number().int().min(20).max(500).optional().describe("frame width (default 100)"),
  rows: z.coerce.number().int().min(5).max(200).optional().describe("frame height (default 40)"),
  width: z.coerce.number().int().min(200).max(4000).optional().describe("viewport width in px for the responsive rules (default cols * 8)"),
});

type TerminalArgs = z.infer<typeof TerminalArgsSchema>;

interface TerminalResult {
  success: boolean;
  message?: string;
  data?: { screen: string; cols: number; rows: number; widthPx: number; frame: string }[];
}

interface HeadlessTerminal {
  write(data: string, cb?: () => void): void;
  buffer: {
    active: {
      length: number;
      getLine(y: number): { translateToString(trimRight?: boolean): string } | undefined;
    };
  };
  dispose?(): void;
}

/** Feed text through xterm's parser and read back what the terminal shows. */
async function renderFrame(text: string, cols: number, rows: number): Promise<string> {
  const require = createRequire(import.meta.url);
  const { Terminal } = require("@xterm/headless") as { Terminal: new (o: Record<string, unknown>) => HeadlessTerminal };
  const term = new Terminal({ cols, rows, scrollback: 0, allowProposedApi: true });
  // A terminal moves a row down on LF but keeps the column: plain "\n"
  // between lines would make every line start where the last one ended.
  const crlf = text.split("\n").join("\r\n");
  // write() parses asynchronously; its callback fires once the queue drained.
  await new Promise<void>((resolve) => term.write(crlf, resolve));
  const buffer = term.buffer.active;
  const lines: string[] = [];
  for (let y = 0; y < Math.min(rows, buffer.length); y++) {
    lines.push(buffer.getLine(y)?.translateToString(true) ?? "");
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  term.dispose?.();
  return lines.join("\n");
}

async function capture(args: TerminalArgs): Promise<TerminalResult> {
  const cols = args.cols ?? 100;
  const rows = args.rows ?? 40;
  const widthPx = args.width ?? cols * 8;
  const screens = args.screen ? [args.screen] : Object.keys(SCREEN_INDEX);
  const data: NonNullable<TerminalResult["data"]> = [];
  for (const screen of screens) {
    const index = SCREEN_INDEX[screen];
    if (index === undefined) {
      return { success: false, message: `Unknown screen "${screen}". Available: ${Object.keys(SCREEN_INDEX).join(", ")}` };
    }
    const text = renderLayoutText(defaultLayout, { cols, rows, widthPx, stackChild: { page: index } }).join("\n");
    const frame = await renderFrame(text, cols, rows);
    data.push({ screen, cols, rows, widthPx, frame });
    if (!isJsonMode()) {
      console.log(`--- ${screen} · ${cols}x${rows} · ${widthPx}px ---`);
      console.log(frame);
      console.log("");
    }
  }
  return { success: true, message: "ok", data };
}

export const terminalCommand: CLICommand<Record<string, never>, TerminalArgs, TerminalResult> = {
  name: "terminal",
  description: "Render the layout preview through a real headless terminal at a given size.",
  inputSchema: TerminalArgsSchema,
  execute: capture,
};
