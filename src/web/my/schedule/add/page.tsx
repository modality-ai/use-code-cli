import React from "react";
import { todayKey } from "../../../../lib/schedule-date";
import { findProject, normalizeProjectPath, readProjects } from "../../../../lib/projects";
import ScheduleAddPage from "./ScheduleAddPage.client";

export interface ScheduleAddRouteProps {
  date: string;
  project?: string;
}

/** Resolve a ?project= value to the canonical workspace path (cwd). */
async function canonicalProject(value: string): Promise<string> {
  const matches = findProject(await readProjects(), value);
  // Ambiguous or unknown values stay as given; only a unique match is rewritten.
  return normalizeProjectPath(matches.length === 1 ? matches[0]!.cwd : value);
}

export default function ScheduleAddRoute({ date, project }: ScheduleAddRouteProps) {
  return <ScheduleAddPage date={date} project={project} />;
}

export async function loadData(
  props?: { request?: Request; resolveProject?: (value: string) => Promise<string> },
): Promise<ScheduleAddRouteProps> {
  const url = props?.request ? new URL(props.request.url) : undefined;
  const project = url?.searchParams.get("project") || undefined;
  // Schedule entries are keyed by the real workspace path; an older link may
  // still carry the encoded Claude dir name, so canonicalize before storing.
  const resolve = props?.resolveProject ?? canonicalProject;
  return { date: todayKey(), project: project ? await resolve(project) : undefined };
}
