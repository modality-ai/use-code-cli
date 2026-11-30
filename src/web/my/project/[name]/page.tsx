import React from "react";
import ProjectExec from "./ProjectExec.client";

export interface ProjectExecPageProps {
  name?: string;
}

export default function ProjectExecPage(props: ProjectExecPageProps) {
  const name = props?.name || "";
  return <ProjectExec name={name} />;
}

export async function loadData(props?: { params?: Record<string, string>; name?: string }): Promise<ProjectExecPageProps> {
  const name = props?.name || props?.params?.name || "";
  return { name };
}
