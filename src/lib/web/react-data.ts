import type { SddDirSource } from "../stores/helper/sdd-dir-source";
import type { ProjectPoEntry } from "../stores/project-store";

/** INFO: Project detail payload, either the config itself or an aiTool result envelope. */
export interface ProjectConfigResult extends ProjectPoEntry {
  success?: boolean;
  message?: string;
  /** INFO: The stored po, "" when unset; `po` is the one in effect. */
  rawPo?: string;
  /** INFO: The stored agentBin, "" when unset; `agentBin` is the one in effect. */
  rawAgentBin?: string;
  /** INFO: Absolute path in use; `sddDir` is the stored value. */
  effectiveSddDir?: string;
  sddDirSource?: SddDirSource;
  data?: ProjectConfigResult | null;
}
