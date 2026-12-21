"use client";

import React, { useCallback, useEffect, useState } from "react";
import { ChatPlusIcon } from "../../../../lib/web/icons";
import { looksLikeAgentBin } from "../../../../lib/agent-command";

export type AgentBinSource = "config" | "global" | "path" | "none";

export interface CreateSessionPageProps {
  project?: string;
  agentBin?: string;
  agentBinSource?: AgentBinSource;
  namePlaceholder?: string;
  /** This project's PO session name; the PO button fills it in when set. */
  poName?: string;
  /** Injectable for tests; defaults to window.location.assign. */
  navigate?: (href: string) => void;
  /** Injectable for tests; defaults to fetch. */
  fetchImpl?: typeof fetch;
}

const PICKER_HREF = "/my/projects?from=session-create";

const eyebrow = "block text-[10px] font-medium uppercase leading-[14px] tracking-[0.16em] text-text-muted";
const fieldClass =
  "mt-1 h-11 w-full rounded-field border border-border bg-surface px-3 text-sm text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus";

const basename = (value: string) => String(value || "").replace(/\/+$/, "").split(/[\\/]/).pop() || value;

const sourceCaption: Record<Exclude<AgentBinSource, "none">, string> = {
  config: "from project config",
  global: "from GLOBAL_AGENT_BIN",
  path: "found on PATH",
};

function agentBinWarning(value: string): string | null {
  return looksLikeAgentBin(value) ? null : "Extra arguments belong in the Args field below, not in Agent bin.";
}

interface ReopenResponse {
  success?: boolean;
  sessionId?: string;
  name?: string;
  pid?: number;
  status?: string;
  online?: boolean;
  error?: string;
}

interface HelpResponse {
  success?: boolean;
  code?: number;
  output?: string;
  error?: string;
}

export default function CreateSessionPage({
  project,
  agentBin: initialAgentBin = "",
  agentBinSource = "none",
  namePlaceholder = "",
  poName = "",
  navigate,
  fetchImpl,
}: CreateSessionPageProps) {
  const doFetch = fetchImpl ?? fetch;
  const [agentBin, setAgentBin] = useState(initialAgentBin);
  const [name, setName] = useState("");
  const [extraArgs, setExtraArgs] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set when the session started but did not come online in time.
  const [offline, setOffline] = useState<{ sessionId: string } | null>(null);
  const [help, setHelp] = useState<{ code: number; output: string } | null>(null);
  const [helpError, setHelpError] = useState<string | null>(null);
  const [helpLoading, setHelpLoading] = useState(false);

  const navigateTo = useCallback((href: string) => {
    if (navigate) navigate(href);
    else window.location.assign(href);
  }, [navigate]);

  useEffect(() => {
    if (!project) navigateTo(PICKER_HREF);
  }, [project, navigateTo]);

  const binWarning = agentBinWarning(agentBin);
  const canCreate = agentBin.trim().length > 0 && !binWarning && !creating && !offline;

  const loadHelp = async () => {
    setHelpLoading(true);
    setHelpError(null);
    try {
      const response = await doFetch("/my/api/agent/help", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ bin: agentBin.trim() }),
      });
      const payload = (await response.json().catch(() => null)) as HelpResponse | null;
      if (!response.ok || payload?.success === false) {
        setHelpError(payload?.error || `Could not read the agent help. (${response.status})`);
        setHelp(null);
      } else {
        setHelp({ code: payload?.code ?? 0, output: payload?.output ?? "" });
      }
    } catch (cause) {
      setHelpError(cause instanceof Error ? cause.message : String(cause));
      setHelp(null);
    } finally {
      setHelpLoading(false);
    }
  };

  const create = async () => {
    if (!project || !canCreate) return;
    setCreating(true);
    setError(null);
    setOffline(null);
    const trimmedName = name.trim();
    const trimmedArgs = extraArgs.trim();
    const body = {
      project,
      // Only send the bin when it differs from the prefill, so the project
      // default stays in charge when the field was not touched.
      ...(agentBin.trim() !== initialAgentBin.trim() ? { agentBin: agentBin.trim() } : {}),
      ...(trimmedArgs ? { args: trimmedArgs } : {}),
      ...(trimmedName ? { name: trimmedName } : {}),
    };
    try {
      const response = await doFetch("/my/api/session/reopen", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = (await response.json().catch(() => null)) as ReopenResponse | null;
      if (!response.ok || payload?.success === false) {
        setError(payload?.error || `Could not create the session. (${response.status})`);
        setCreating(false);
        return;
      }
      const sessionId = payload?.sessionId ?? "";
      if (payload?.online === false) {
        setOffline({ sessionId });
        return;
      }
      navigateTo("/my/session/" + encodeURIComponent(sessionId));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setCreating(false);
    }
  };

  if (!project) {
    return (
      <main className="w-full max-w-form">
        <h1 className="text-2xl font-semibold font-display text-text-primary">Choose a project first</h1>
        <p className="mt-3 text-sm text-text-muted" role="status">
          A session belongs to a project. Redirecting to the picker…
        </p>
        <a
          href={PICKER_HREF}
          className="mt-4 inline-flex text-sm text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        >
          Open the project picker
        </a>
      </main>
    );
  }

  const disabled = creating || offline !== null;

  return (
    <main className="w-full max-w-form">
      <a
        href={PICKER_HREF}
        className="inline-flex items-center gap-1 text-xs text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
      >
        ← Choose another project
      </a>
      <h1 className="mt-2 text-2xl font-semibold font-display text-text-primary">New session</h1>
      <p className="mt-1 text-sm text-text-muted" data-testid="selected-project">Project: {project}</p>

      {error && (
        <p
          className="mt-3 rounded-field border border-orange bg-orange/10 p-3 text-sm text-orange"
          role="alert"
        >
          {error}
        </p>
      )}

      <form
        className="mt-4"
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <label htmlFor="agent-bin" className={eyebrow}>
          Agent bin
        </label>
        <input
          id="agent-bin"
          type="text"
          value={agentBin}
          placeholder={agentBinSource === "none" ? "No agent found, enter a path" : undefined}
          disabled={disabled}
          aria-busy={creating}
          aria-invalid={binWarning ? true : undefined}
          aria-describedby={binWarning ? "agent-bin-warning" : undefined}
          onInput={(event) => setAgentBin(event.currentTarget.value)}
          className={`${fieldClass} font-code disabled:opacity-60`}
        />
        {binWarning && (
          <p id="agent-bin-warning" className="mt-1 text-xs text-orange" role="alert">
            {binWarning}
          </p>
        )}
        {agentBinSource !== "none" && (
          <p className="mt-1 text-xs text-text-muted">
            {sourceCaption[agentBinSource]} ·{" "}
            <a
              href={`/my/project/${encodeURIComponent(project)}/config`}
              className="text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
            >
              Edit default →
            </a>
          </p>
        )}

        <label htmlFor="session-args" className={`mt-4 ${eyebrow}`}>
          Args (optional)
        </label>
        <input
          id="session-args"
          type="text"
          value={extraArgs}
          placeholder="e.g. James or --model opus"
          disabled={disabled}
          aria-busy={creating}
          onInput={(event) => setExtraArgs(event.currentTarget.value)}
          className={`${fieldClass} font-code disabled:opacity-60`}
        />
        <p className="mt-1 text-xs text-text-muted">Appended to the agent command, like `claude James` in a terminal.</p>

        <div className="mt-4 flex items-center justify-between gap-2">
          <label htmlFor="session-name" className={eyebrow}>
            Session name (optional)
          </label>
          <button
            type="button"
            data-testid="fill-po-name"
            aria-label={poName ? `Use the PO session name (${poName})` : "Use the PO session name"}
            title={poName ? undefined : "No PO name is configured for this project"}
            disabled={disabled || !poName}
            onClick={() => setName(poName)}
            className="inline-flex h-9 shrink-0 items-center rounded-field border border-border bg-surface px-3 text-xs font-medium text-text-primary hover:bg-border/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-50 max-sm:h-11"
          >
            PO
          </button>
        </div>
        <input
          id="session-name"
          type="text"
          value={name}
          placeholder={namePlaceholder}
          disabled={disabled}
          aria-busy={creating}
          onInput={(event) => setName(event.currentTarget.value)}
          className={`${fieldClass} font-code disabled:opacity-60`}
        />

        <button
          type="submit"
          disabled={!canCreate}
          aria-busy={creating}
          className="mt-5 inline-flex h-11 w-full items-center justify-center gap-2 rounded-pill border border-teal-line bg-teal-soft px-4 text-sm font-medium text-accent-collaboration hover:border-accent-collaboration hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto"
        >
          <ChatPlusIcon className="h-4 w-4 shrink-0" />
          {creating ? "Creating…" : "Create session"}
        </button>

        {creating && (
          <p className="mt-2 text-sm text-text-muted" role="status">
            Starting <span className="font-code">{basename(agentBin)}</span> in{" "}
            <span className="font-code">{basename(project)}</span>…
          </p>
        )}
        {offline && (
          <p className="mt-2 text-sm text-text-muted" role="status">
            Session started but not online yet.{" "}
            <a
              href={"/my/session/" + encodeURIComponent(offline.sessionId)}
              className="text-accent-collaboration hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
            >
              Open anyway →
            </a>
          </p>
        )}
      </form>

      <section className="mt-8 border-t border-border pt-4" aria-label="Agent help">
        <h2 className="text-sm font-semibold text-text-primary">{basename(agentBin || "agent")} --help</h2>
        <p className="mt-1 text-xs text-text-muted">
          What the agent accepts on its command line, for filling in Args.
        </p>
        <button
          type="button"
          onClick={() => void loadHelp()}
          disabled={helpLoading || !agentBin.trim() || binWarning !== null}
          className="mt-2 inline-flex h-9 items-center rounded-field border border-border bg-surface px-3 text-sm text-text-primary hover:bg-border/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-50"
        >
          {helpLoading ? "Loading…" : "Show help"}
        </button>
        {helpError && (
          <p className="mt-2 rounded-field border border-orange bg-orange/10 p-3 text-sm text-orange" role="alert">
            {helpError}
          </p>
        )}
        {help && (
          <pre
            data-testid="agent-help"
            className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap rounded-field border border-border bg-surface p-3 font-code text-xs text-text-primary"
          >
            {help.output || "(no help output)"}
          </pre>
        )}
      </section>
    </main>
  );
}
