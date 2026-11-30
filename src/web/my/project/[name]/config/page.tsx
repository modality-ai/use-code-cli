import React from "react";
import { aiTool } from "../../../../../scripts/index";
import type { ProjectConfigResult } from "../../../../../lib/web/react-data";
import ProjectConfig from "./ProjectConfig.client";

interface ProjectConfigInitial {
  name: string;
  data?: ProjectConfigResult | null;
}

interface ProjectConfigPageProps {
  name?: string;
  initial?: ProjectConfigInitial;
}

export default function ProjectConfigPage(props: ProjectConfigPageProps) {
  const name = props?.name || props?.initial?.name || "";
  const initial = props?.initial ?? { name, data: null };
  return <ProjectConfig name={name} initial={initial} />;
}

export async function loadData(props?: { params?: Record<string, string>; name?: string }): Promise<ProjectConfigPageProps> {
  const name = props?.name || props?.params?.name || "";
  const result: ProjectConfigResult = await aiTool.execute({ command: "project", target: name });
  return { name, initial: { name, data: result } };
}
