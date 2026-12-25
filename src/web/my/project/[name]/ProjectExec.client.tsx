"use client";

import { useState } from "react";
import { stripPtyStreamSentinel } from "../../../../lib/pty-stream";
import IconLink from "../../../../lib/ui/atoms/IconLink";
import PageHeader from "../../../../lib/ui/molecules/PageHeader";
import PtyTerminalPanel from "../../../../lib/ui/molecules/PtyTerminalPanel.client";
import { usePtyJobScreen } from "../../../../lib/use-pty-job-screen";
import { CalendarPlusIcon, ChatPlusIcon, SettingsIcon } from "../../../../lib/web/icons";
import { useHerePath, useReturnPoint } from "../../../../lib/web/return-point";

export interface ProjectExecProps {
  name?: string;
}

export default function ProjectExec({ name = "" }: ProjectExecProps) {

  const [command, setCommand] = useState("");
  // Raw PTY bytes are still drained into `output` so no history is lost; the
  // live view renders the server's rendered screen frame instead.
  const [output, setOutput] = useState<string | null>(null);
  const [showRawLog, setShowRawLog] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [cwd, setCwd] = useState<string | null>(null);
  const [inBackground, setInBackground] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [stdin, setStdin] = useState("");

  // A null jobId stops polling and clears the screen; a new id starts a fresh poll.
  const { screen, screenLive, screenFailed, finish } = usePtyJobScreen(jobId);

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
    setShowRawLog(false);
    setJobId(null);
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
        // Starts the live frame as soon as the job id is known — before the
        // raw stream starts producing output.
        setJobId(headerJobId);
      }
      const contentType = r.headers.get("Content-Type") || "";
      if (inBackground && contentType.includes("application/json")) {
        const d = await r.json();
        if (d?.success) {
          if (d?.jobId) {
            activeJobId = String(d.jobId);
            setJobId(activeJobId);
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
      if (!backgroundStarted && activeJobId) await finish(activeJobId);
    }
  };

  const toggleRawLog = () => setShowRawLog((value) => !value);

  const here = useHerePath(`/my/project/${encodeURIComponent(name)}`);
  useReturnPoint(here, name || "Project");

  return (
    <div>
      <PageHeader
        returnFor={here}
        trail={[
          { label: "Home", href: "/" },
          { label: "Projects", href: "/my/projects" },
          { label: name || "Project", title: name || undefined, truncate: true },
        ]}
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
