"use client";

import { useEffect, useRef, useState } from "react";
import { stripPtyStreamSentinel } from "../../../../lib/pty-stream";
import IconLink from "../../../../lib/ui/atoms/IconLink";
import PageHeader from "../../../../lib/ui/molecules/PageHeader";
import PtyTerminalPanel from "../../../../lib/ui/molecules/PtyTerminalPanel.client";
import { CalendarPlusIcon, ChatPlusIcon, SettingsIcon } from "../../../../lib/web/icons";

export interface ProjectExecProps {
  name?: string;
}

/** How often to read the server-rendered PTY frame while a job is live. */
const SCREEN_POLL_MS = 250;

/** A hung read must not pin the in-flight guard forever. */
const SCREEN_FETCH_TIMEOUT_MS = 3000;

/** Consecutive transient failures tolerated before the raw log takes over. */
const MAX_SCREEN_ERRORS = 3;

// "gone" is final (job exited, buffer disposed); "error" is retryable.
type ScreenRead =
  | { kind: "frame"; screen: string; live: boolean }
  | { kind: "gone" }
  | { kind: "error" };

export default function ProjectExec({ name = "" }: ProjectExecProps) {

  const [command, setCommand] = useState("");
  // Raw PTY bytes are still drained into `output` so no history is lost; the
  // live view renders the server's rendered screen frame instead.
  const [output, setOutput] = useState<string | null>(null);
  const [screen, setScreen] = useState<string | null>(null);
  const [showRawLog, setShowRawLog] = useState(false);
  const [screenLive, setScreenLive] = useState(false);
  const [screenFailed, setScreenFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [cwd, setCwd] = useState<string | null>(null);
  const [inBackground, setInBackground] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [stdin, setStdin] = useState("");

  const mountedRef = useRef(true);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Bumped on every stop so an in-flight tick from an older poll is ignored.
  const pollGenRef = useRef(0);
  const screenInFlightRef = useRef(false);
  const runSeqRef = useRef(0);
  // Last frame a poll delivered, so the exit read can be skipped when it was
  // already the final frame (avoids a redundant request and its 404).
  const lastScreenRef = useRef<{ screen: string; live: boolean } | null>(null);

  function stopPolling(): void {
    pollGenRef.current += 1;
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    screenInFlightRef.current = false;
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopPolling();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function readScreen(id: string): Promise<ScreenRead> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), SCREEN_FETCH_TIMEOUT_MS);
    try {
      const r = await fetch("/my/api/pty/screen?jobId=" + encodeURIComponent(id), {
        signal: controller.signal,
      });
      if (r.status === 404 || r.status === 410) return { kind: "gone" };
      if (!r.ok) return { kind: "error" };
      const d = await r.json();
      if (typeof d?.screen !== "string") return { kind: "error" };
      return { kind: "frame", screen: d.screen, live: d.live === true };
    } catch {
      return { kind: "error" };
    } finally {
      clearTimeout(timeout);
    }
  }

  function startPolling(id: string): void {
    stopPolling();
    const gen = pollGenRef.current;
    const isCurrent = () => mountedRef.current && pollGenRef.current === gen;
    let gotFrame = false;
    let consecutiveErrors = 0;
    const tick = async () => {
      if (!isCurrent() || screenInFlightRef.current) return;
      screenInFlightRef.current = true;
      try {
        const result = await readScreen(id);
        if (!isCurrent()) return;
        if (result.kind === "gone") {
          // Buffer disposed on exit: keep the last frame and let the raw log
          // stand in if we never got one.
          setScreenFailed(true);
          setScreenLive(false);
          stopPolling();
          return;
        }
        if (result.kind === "error") {
          // A transient failure must not freeze the live view; give up only
          // when every attempt has failed and no frame ever arrived.
          if (gotFrame) return;
          consecutiveErrors += 1;
          if (consecutiveErrors >= MAX_SCREEN_ERRORS) {
            setScreenFailed(true);
            setScreenLive(false);
            stopPolling();
          }
          return;
        }
        gotFrame = true;
        consecutiveErrors = 0;
        lastScreenRef.current = { screen: result.screen, live: result.live };
        setScreen(result.screen);
        setScreenFailed(false);
        setScreenLive(result.live);
        if (!result.live) stopPolling();
      } finally {
        if (isCurrent()) screenInFlightRef.current = false;
      }
    };
    void tick();
    pollRef.current = setInterval(() => { void tick(); }, SCREEN_POLL_MS);
  }

  async function finishPolling(id: string, runToken: number): Promise<void> {
    stopPolling();
    if (!mountedRef.current || runSeqRef.current !== runToken) return;
    // A poll that already saw live:false holds the final frame; re-reading can
    // only race eviction and add a redundant 404.
    if (lastScreenRef.current !== null && lastScreenRef.current.live === false) {
      setScreenLive(false);
      return;
    }
    const result = await readScreen(id);
    if (!mountedRef.current || runSeqRef.current !== runToken) return;
    // A finished job may already be evicted server-side; the last polled frame
    // stays on screen in that case.
    if (result.kind === "frame") {
      lastScreenRef.current = { screen: result.screen, live: result.live };
      setScreen(result.screen);
      setScreenFailed(false);
    } else {
      setScreenFailed(true);
    }
    setScreenLive(false);
  }

  const sendToPty = async (data: string) => {
    if (!jobId) return;
    try {
      const r = await fetch("/my/api/pty/input", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId, data }),
      });
      if (!r.ok) setError("failed to send input (" + r.status + ")");
    } catch (e) {
      setError(String(e));
    }
  };

  const run = async () => {
    if (!command.trim() || running) return;
    setRunning(true);
    setError(null);
    setOutput("");
    setScreen(null);
    setScreenLive(false);
    setScreenFailed(false);
    setShowRawLog(false);
    setJobId(null);
    lastScreenRef.current = null;
    stopPolling();
    const runToken = ++runSeqRef.current;
    // Track the id locally: `jobId` state is stale inside this async closure.
    let activeJobId = "";
    let backgroundStarted = false;
    try {
      const r = await fetch("/my/api/project/" + encodeURIComponent(name || "") + "/exec", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, command, background: inBackground }),
      });
      const cwdHeader = r.headers.get("X-Cwd");
      if (cwdHeader) setCwd(decodeURIComponent(cwdHeader));
      const headerJobId = r.headers.get("X-Job-Id") || "";
      if (headerJobId) {
        activeJobId = headerJobId;
        setJobId(headerJobId);
        // Start the live frame as soon as the job id is known — before the
        // raw stream starts producing output.
        startPolling(headerJobId);
      }
      const contentType = r.headers.get("Content-Type") || "";
      if (inBackground && contentType.includes("application/json")) {
        const d = await r.json();
        if (d?.success) {
          if (d?.jobId) {
            activeJobId = String(d.jobId);
            setJobId(activeJobId);
            startPolling(activeJobId);
          }
          setOutput(`Started in background\nPID: ${d?.pid}\nLog: ${d?.log}\n jobId: ${d?.jobId}`);
          backgroundStarted = true;
        } else {
          setError(d?.error || "failed to start background process");
        }
        return;
      }
      if (!r.ok) {
        // API errors (404 project not found, 400 missing fields) arrive as
        // JSON, not a terminal stream — surface them as errors, not output.
        try {
          const d = await r.json();
          setError(d?.error || "request failed: " + r.status);
        } catch {
          setError("request failed: " + r.status);
        }
        setRunning(false);
        return;
      }
      const reader = r.body?.getReader();
      if (!reader) {
        setError("no response body");
        setRunning(false);
        return;
      }
      const decoder = new TextDecoder();
      let accumulated = "";
      // The server prefixes one sentinel byte so headers flush before silent
      // output; drop it from the first chunk so it never reaches the raw log.
      let sentinelHandled = false;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        accumulated += decoder.decode(value, { stream: true });
        // Skip empty reads so a zero-length first chunk cannot consume the
        // one-shot strip before the sentinel arrives.
        if (!sentinelHandled && accumulated.length > 0) {
          accumulated = stripPtyStreamSentinel(accumulated);
          sentinelHandled = true;
        }
        setOutput(accumulated);
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setRunning(false);
      if (!backgroundStarted) {
        if (activeJobId) await finishPolling(activeJobId, runToken);
        else stopPolling();
      }
    }
  };

  const toggleRawLog = () => setShowRawLog((value) => !value);

  return (
    <div>
      <PageHeader
        backHref="/my/projects"
        backLabel="← Back to projects"
        title={`Project: ${name}`}
        actions={
          <>
            <IconLink
              href={`/my/project/${encodeURIComponent(name)}/config`}
              label="Project config"
              icon={<SettingsIcon />}
            />
            <IconLink
              href={`/my/schedule/add?project=${encodeURIComponent(name)}`}
              label="Add schedule item"
              icon={<CalendarPlusIcon />}
            />
            <IconLink
              href={`/my/sessions/new?project=${encodeURIComponent(name)}`}
              label="Create session"
              icon={<ChatPlusIcon />}
            />
          </>
        }
      />
      <div className="mb-2">
        <input
          id="bash-command"
          type="text"
          value={command}
          onInput={(e) => setCommand(e.currentTarget.value)}
          onKeyDown={(e) => { if (e.key === "Enter") run(); }}
          placeholder="Enter bash command..."
          className="w-full px-3 py-2 rounded-sm border border-border bg-surface text-text-primary font-code"
        />
      </div>
      <div className="flex items-center gap-3 mb-4">
        <button
          id="bash-run"
          onClick={run}
          disabled={running || !command.trim()}
          className="px-3 py-2 rounded-sm border border-border bg-surface text-text-primary cursor-pointer"
        >
          {running ? "Running..." : "Run"}
        </button>
        <label className="flex items-center gap-1 text-sm text-text-muted cursor-pointer">
          <input
            id="bash-background"
            type="checkbox"
            checked={inBackground}
            onChange={(e) => setInBackground(e.target.checked)}
          />
          Run in background
        </label>
      </div>
      {cwd && <div className="text-xs text-text-muted mb-2 font-code">cwd: {cwd}</div>}
      <PtyTerminalPanel
        jobId={jobId}
        stdin={stdin}
        onStdinChange={setStdin}
        onSend={sendToPty}
        screen={screen}
        screenLive={screenLive}
        screenFailed={screenFailed}
        output={output}
        showRawLog={showRawLog}
        onToggleRawLog={toggleRawLog}
        error={error}
      />
    </div>
  );
}
