import type { ProjectPoEntry } from "../stores/project-store";

/** Project detail payload, either the config itself or an aiTool result envelope. */
export interface ProjectConfigResult extends ProjectPoEntry {
  success?: boolean;
  message?: string;
  data?: ProjectConfigResult | null;
}
