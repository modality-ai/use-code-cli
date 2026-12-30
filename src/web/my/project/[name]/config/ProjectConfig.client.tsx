"use client";

import { useState } from "react";
import type { ProjectConfigResult } from "../../../../../lib/web/react-data";
import Breadcrumb from "../../../../../lib/ui/molecules/Breadcrumb";
import { useHerePath, useReturnPoint } from "../../../../../lib/web/return-point";

function formatUpdated(value: ProjectConfigResult["updatedAt"]): string {
  if (value === null || value === undefined || value === "" || value === 0) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString();
}

interface ProjectConfigInitial extends ProjectConfigResult {
  name?: string;
}

interface ProjectConfigProps {
  name?: string;
  initial?: ProjectConfigInitial | null;
}

export default function ProjectConfig({ name = "", initial }: ProjectConfigProps) {
  const result = initial?.data ?? initial ?? null;
  const detail = result?.data ?? (result && !result.success ? null : result);
  const ok = Boolean(detail);

  const baseConfig = (detail && typeof detail === "object") ? detail : {};

  const startPo = typeof baseConfig?.po === "string" ? baseConfig.po : "";
  const startAgentBin = typeof baseConfig?.agentBin === "string" ? baseConfig.agentBin : "";

  const [value, setValue] = useState(startPo);
  const [saved, setSaved] = useState(startPo);
  const [agentBinValue, setAgentBinValue] = useState(startAgentBin);
  const [savedAgentBin, setSavedAgentBin] = useState(startAgentBin);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const changed = value !== saved || agentBinValue !== savedAgentBin;

  const projectHref = `/my/project/${encodeURIComponent(name)}`;
  const here = useHerePath(`${projectHref}/config`);
  useReturnPoint(here, name ? `Config · ${name}` : "Config");
  const header = (
    <Breadcrumb
      className="mb-4 flex flex-wrap items-center gap-2"
      currentClassName="text-xl font-semibold"
      returnFor={here}
      items={[
        { label: "Home", href: "/" },
        { label: "Projects", href: "/my/projects" },
        ...(name ? [{ label: name, href: projectHref, title: name, truncate: true }] : []),
        { label: "Config", title: name ? `Project config: ${name}` : "Project config" },
      ]}
    />
  );

  const save = async () => {
    if (!changed || saving) return;
    setSaving(true);
    setError(null);
    setStatus(null);
    try {
      const payload = { po: value, agentBin: agentBinValue };
      const r = await fetch("/my/api/project/" + encodeURIComponent(name || "") + "/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d?.success) {
        setError(d?.error || "failed to save");
        return;
      }
      const nextPo = (typeof d?.data?.po === "string" ? d.data.po : (typeof d?.po === "string" ? d.po : value));
      const nextAgentBin = (typeof d?.data?.agentBin === "string" ? d.data.agentBin : (typeof d?.agentBin === "string" ? d.agentBin : agentBinValue));
      setSaved(nextPo);
      setValue(nextPo);
      setSavedAgentBin(nextAgentBin);
      setAgentBinValue(nextAgentBin);
      setStatus("Saved");
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  if (!ok) {
    return (
      <div className="max-w-4xl">
        {header}
        <div className="bg-surface border border-border rounded-xl p-6">
          {/* The way out is the breadcrumb above (Projects / ⟨name⟩). */}
          <p className="text-text-primary">{result?.message || "Project not found."}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-4xl">
      {header}
      <div className="bg-surface border border-border rounded-xl p-6">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2">
          <dt className="font-medium">cwd</dt>
          <dd>{detail?.cwd ?? "—"}</dd>
          <dt className="font-medium">dirName</dt>
          <dd>{detail?.dir ?? "—"}</dd>
          <dt className="font-medium">sessions</dt>
          <dd>{detail?.sessions ?? 0} sessions ({detail?.active ?? 0} active)</dd>
          <dt className="font-medium">active</dt>
          <dd>{detail?.active ?? 0}</dd>
          <dt className="font-medium">updated</dt>
          <dd>{formatUpdated(detail?.updatedAt)}</dd>
          <dt className="font-medium">path</dt>
          <dd>{detail?.path ?? "—"}</dd>
        </dl>
        <div className="mt-4">
          <label htmlFor="project-po" className="block font-medium mb-1">Project PO</label>
          <div className="flex gap-2 items-center">
            <input
              id="project-po"
              aria-label="Project PO"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              className="border border-border rounded px-2 py-1 bg-surface text-text-primary"
            />
          </div>
          {status && <p className="text-text-muted text-sm mt-1">{status}</p>}
          {error && <p className="text-orange text-sm mt-1">{error}</p>}
        </div>
        <div className="mt-4">
          <label htmlFor="agent-bin" className="block font-medium mb-1">Agent bin (binary)</label>
          <input
            id="agent-bin"
            aria-label="Agent bin (binary)"
            value={agentBinValue}
            onChange={(e) => setAgentBinValue(e.target.value)}
            className="border border-border rounded px-2 py-1 bg-surface text-text-primary w-full"
          />
        </div>
        <div className="mt-4">
          <button
            type="button"
            onClick={save}
            disabled={saving || !changed}
            className="px-3 py-1 rounded bg-accent-collaboration text-accent-ink disabled:opacity-50"
          >
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}
