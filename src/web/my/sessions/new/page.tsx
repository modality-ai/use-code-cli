import React from "react";
import { readProjects, findProject, normalizeProjectPath } from "../../../../lib/projects";
import { encodeProjectDir, readSessions } from "../../../../lib/sessions";
import { getProjectPo } from "../../../../lib/stores/project-store";
import { resolveAgentBin, type AgentBinLayer } from "../../../../lib/agent-bin";
import { defaultSessionName, sameProject } from "../../../../lib/session-create";
import CreateSessionPage from "./CreateSessionPage.client";

export interface CreateSessionPageProps {
  project?: string;
  agentBin?: string;
  agentBinSource?: AgentBinLayer;
  namePlaceholder?: string;
  poName?: string;
}

export default function CreateSessionRoute(props: CreateSessionPageProps) {
  return <CreateSessionPage {...props} />;
}

/** Resolve a ?project= value to the canonical workspace path (cwd). */
async function canonicalProject(value: string): Promise<string> {
  const matches = findProject(await readProjects(), value);
  // Ambiguous or unknown values stay as given; only a unique match is rewritten.
  return normalizeProjectPath(matches.length === 1 ? matches[0]!.cwd : value);
}

export async function loadData(
  props?: { request?: Request; resolveProject?: (value: string) => Promise<string> },
): Promise<CreateSessionPageProps> {
  const url = props?.request ? new URL(props.request.url) : undefined;
  const requested = url?.searchParams.get("project") || undefined;
  if (!requested) return {};
  const resolve = props?.resolveProject ?? canonicalProject;
  const project = await resolve(requested);
  const dir = encodeProjectDir(project);
  const { bin: agentBin, layer } = resolveAgentBin(dir);
  const taken = (await readSessions(true))
    .filter((s) => sameProject(s, project, dir))
    .map((s) => String(s.name ?? ""));
  return {
    project,
    agentBin,
    agentBinSource: layer,
    // Preview only: the server picks the real name again at create time.
    namePlaceholder: defaultSessionName(project, new Date(), taken),
    poName: getProjectPo(dir, project),
  };
}
