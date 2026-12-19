import React from "react";
import { aiTool } from "../../../scripts/index";
import ProjectsApp from "./ProjectsApp.client";
import type { Project, ProjectsMode } from "./ProjectsApp.client";

export interface ProjectsPageProps {
  initial?: Project[];
  mode?: ProjectsMode;
}

export default function ProjectsPage(props: ProjectsPageProps) {
  const initial = Array.isArray(props?.initial) ? props.initial : [];
  return <ProjectsApp initial={initial} mode={props.mode} />;
}

export async function loadData(props?: { params?: Record<string, string>; request?: Request }): Promise<ProjectsPageProps> {
  const result = (await aiTool.execute({ command: "projects" })) as { success?: boolean; data?: unknown[] };
  const projects = Array.isArray(result?.data) ? (result.data as Project[]) : [];
  const url = props?.request ? new URL(props.request.url) : undefined;
  const from = url?.searchParams.get("from");
  const mode = from === "schedule-add" || from === "session-create" ? (from as ProjectsMode) : undefined;
  return { initial: projects, mode };
}
