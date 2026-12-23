"use client";

import { stripAnsi } from "modality-cli-kit/strip-ansi";
import { renderScreenNodes } from "../../screen-nodes";

export interface PtyTerminalPanelProps {
  /** The running job; the keystroke bar shows only while one exists. */
  jobId: string | null;
  stdin: string;
  onStdinChange: (value: string) => void;
  /** Sends raw bytes to the job's PTY. */
  onSend: (data: string) => void;
  /** Server-rendered screen frame; null until the first frame arrives. */
  screen: string | null;
  screenLive: boolean;
  screenFailed: boolean;
  /** Raw PTY log; null (the default) hides the raw-log toggle and fallback. */
  output?: string | null;
  showRawLog?: boolean;
  onToggleRawLog?: () => void;
  /** Shown between the key row and the screen. */
  error?: string | null;
}

// The keystroke bar's key row. Enter sends a bare CR (what a real terminal
// sends) so TUI prompts can be confirmed; the arrows are xterm cursor keys.
const PTY_KEY_BUTTONS: ReadonlyArray<{ id: string; text: string; label: string; data: string }> = [
  { id: "pty-enter", text: "Enter", label: "Send Enter key", data: "\r" },
  { id: "pty-intr", text: "Ctrl-C", label: "Send Ctrl-C", data: "\u0003" },
  { id: "pty-esc", text: "Esc", label: "Send Esc key", data: "\u001b" },
  { id: "pty-left", text: "←", label: "Send Left arrow", data: "\u001b[D" },
  { id: "pty-up", text: "↑", label: "Send Up arrow", data: "\u001b[A" },
  { id: "pty-down", text: "↓", label: "Send Down arrow", data: "\u001b[B" },
  { id: "pty-right", text: "→", label: "Send Right arrow", data: "\u001b[C" },
];

const PRE_CLASS = "border border-border rounded-sm p-3 bg-surface font-code text-sm overflow-auto max-h-96";

/** The PTY control panel: keystroke bar, key row, screen view and raw log. */
export default function PtyTerminalPanel({
  jobId,
  stdin,
  onStdinChange,
  onSend,
  screen,
  screenLive,
  screenFailed,
  output = null,
  showRawLog = false,
  onToggleRawLog,
  error = null,
}: PtyTerminalPanelProps) {
  function sendTyped(): void {
    if (!stdin) return;
    onSend(stdin + "\n");
    onStdinChange("");
  }

  return (
    <>
      {jobId && (
        <div className="mb-2">
          <div className="flex items-center gap-2">
            <input
              id="pty-input"
              type="text"
              value={stdin}
              onInput={(e) => onStdinChange(e.currentTarget.value)}
              onKeyDown={(e) => { if (e.key === "Enter") sendTyped(); }}
              placeholder="Send keystrokes to the running process..."
              className="flex-1 min-w-0 px-3 py-2 rounded-sm border border-border bg-surface text-text-primary font-code"
            />
            <button
              id="pty-send"
              onClick={sendTyped}
              className="px-3 py-2 rounded-sm border border-border bg-surface text-text-primary cursor-pointer"
            >
              Send
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2 mt-2">
            {PTY_KEY_BUTTONS.map((key) => (
              <button
                key={key.id}
                id={key.id}
                type="button"
                // Key buttons send only their sequence; typed text stays in the field.
                onClick={() => onSend(key.data)}
                title={key.label}
                aria-label={key.label}
                className="px-3 py-2 rounded-sm border border-border bg-surface text-text-primary cursor-pointer"
              >
                {key.text}
              </button>
            ))}
          </div>
        </div>
      )}
      {error && <div className="text-red-500 text-sm mb-2">{error}</div>}
      {screen !== null && (
        <div className="mb-1 text-xs text-text-muted" data-testid="pty-screen-status">
          {screenLive ? "Live screen" : "Final screen"}
        </div>
      )}
      {screen !== null ? (
        <pre data-testid="pty-screen" className={`${PRE_CLASS} whitespace-pre leading-none`}>
          {renderScreenNodes(screen)}
        </pre>
      ) : screenFailed && output !== null ? (
        <pre data-testid="pty-raw-fallback" className={`${PRE_CLASS} whitespace-pre leading-none`}>
          {renderScreenNodes(stripAnsi(output))}
        </pre>
      ) : null}
      {output !== null && (
        <div className="mt-2">
          <button
            id="toggle-raw-log"
            type="button"
            onClick={onToggleRawLog}
            className="text-xs text-accent-collaboration hover:underline"
          >
            {showRawLog ? "Hide raw log" : "Show raw log"}
          </button>
          {showRawLog && (
            <pre data-testid="pty-raw-log" className={`mt-2 ${PRE_CLASS} whitespace-pre-wrap`}>
              {stripAnsi(output)}
            </pre>
          )}
        </div>
      )}
    </>
  );
}
