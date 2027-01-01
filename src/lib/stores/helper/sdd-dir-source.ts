/** INFO: Which setting decides a project's SDD folder: its own value, the machine-wide parent folder, or neither. */
export type SddDirSource = "project" | "user-config" | "default";

/** INFO: Text shown after the path in the CLI and on the config page. */
export const SDD_DIR_SOURCE_SUFFIX: Record<SddDirSource, string> = {
  project: "",
  "user-config": " (from use-code-cli config)",
  default: " (default)",
};
