import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CLICommand } from "modality-cli-kit";
import { formatTime, plural } from "../../lib/output/format";
import { findProject, normalizeProjectPath, readProjects, type ProjectInfo } from "../../lib/projects";
import { getProjectConfig, getProjectSettings, setProjectPoAsync } from "../../lib/stores/project-store";
import { configString } from "../../lib/stores/helper/config-string";
import { resolveAgentBin } from "../../lib/agent-bin";
import { encodeProjectDir, projectsDir, readSessions } from "../../lib/sessions";
import { autoclean } from "../../lib/autoclean";
import { resolvePath } from "../../lib/state-paths";

const ProjectArgsSchema = z.object({
  target: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Project workspace path, directory name, or unique path suffix; defaults to the current working directory",
    ),
  autoclean: z
    .boolean()
    .optional()
    .default(false)
    .describe("Clean old sessions of the project, keeping only the most recent N (default 50)"),
  keep: z
    .string()
    .optional()
    .default("50")
    .refine(
      (v) => /^\d+$/.test(v) && Number(v) >= 1,
      "keep must be a positive integer >= 1, e.g. --keep 50",
    )
    .describe("Number of most-recent sessions to keep (default 50)"),
  "dry-run": z
    .boolean()
    .optional()
    .default(false)
    .describe("Report what would be deleted, without deleting it"),
  yes: z
    .boolean()
    .optional()
    .default(false)
    .describe("Delete without stopping at the confirmation gate"),
  po: z
    .string()
    .min(1)
    .optional()
    .describe("Set a custom PO session name for this project (stored in ~/.use-code-cli/projects.json)"),
  project: z
    .string()
    .optional()
    .describe("Project workspace path, directory name, or unique path suffix (default: current working directory)"),
});

type ProjectArgs = z.infer<typeof ProjectArgsSchema>;

function row(label: string, value: string | undefined): string {
  return `  ${label.padEnd(11)} ${value && value.trim() !== "" ? value : "—"}`;
}

async function project(args: ProjectArgs) {
  if (args.autoclean) {
    let keep = args.keep;
    let target = args.project ?? args.target;
    if (target && /^\d+$/.test(target) && keep === "50" && !args.project) {
      keep = target;
      target = undefined;
    }
    return autoclean({
      keep,
      project: target,
      "dry-run": args["dry-run"],
      yes: args.yes,
    });
  }

  const projects = await readProjects();
  const target = normalizeProjectPath(args.target ?? process.cwd());
  const matches = findProject(projects, target);

  if (matches.length > 1) {
    return {
      success: false,
      message: `"${args.target ?? target}" is ambiguous; use a full path:\n${matches
        .map((p) => `  ${p.cwd}  (${p.sessions} session${p.sessions === 1 ? "" : "s"})`)
        .join("\n")}`,
    };
  }

  let proj: ProjectInfo | undefined = matches[0];
  if (!proj) {
    const candidate = resolvePath(target);
    if (existsSync(candidate)) {
      try {
        if (statSync(candidate).isDirectory()) {
          proj = {
            dir: encodeProjectDir(candidate),
            cwd: candidate,
            sessions: 0,
            updatedAt: 0,
          };
        }
      } catch {}
    }
    if (!proj) {
      return {
        success: false,
        message: `No project matches "${args.target ?? target}".\nRun \`use-code-cli projects\` to see the available projects.`,
      };
    }
  }

  if (args.po) {
    try {
      await setProjectPoAsync(proj.dir, args.po);
    } catch (error) {
      return { success: false, message: error instanceof Error ? error.message : String(error) };
    }
    return {
      success: true,
      message: `po set to "${args.po}" for ${proj.cwd}`,
      data: { dir: proj.dir, cwd: proj.cwd, po: args.po },
    };
  }

  const path = join(projectsDir(), proj.dir);
  const live = await readSessions(false);
  const active = live.filter((s) => s.cwd === proj!.cwd).length;
  const agentBin = resolveAgentBin(proj.dir).bin;
  const { po, sddDir } = getProjectSettings(proj.dir, proj.cwd);

  const lines = [
    proj.cwd,
    row("dirName", proj.dir),
    row("sessions", `${plural(proj.sessions, "session")} (${active} active)`),
    row("active", String(active)),
    row("updated", proj.updatedAt ? formatTime(proj.updatedAt) : undefined),
    row("po", po.effective),
    row("agentBin", agentBin),
    row("path", path),
  ];

  return {
    success: true,
    message: lines.join("\n"),
    data: {
      dir: proj.dir,
      cwd: proj.cwd,
      sessions: proj.sessions,
      active,
      updatedAt: proj.updatedAt ? new Date(proj.updatedAt).toISOString() : null,
      path,
      po: po.effective,
      agentBin,
      // INFO: rawPo, rawAgentBin and sddDir are the stored values, "" when unset, for the config page's inputs.
      rawPo: po.raw,
      rawAgentBin: configString(getProjectConfig(proj.dir).agentBin) ?? "",
      sddDir: sddDir.raw,
      effectiveSddDir: sddDir.effective,
      sddDirSource: sddDir.source,
    },
  };
}

export const projectCommand: CLICommand = {
  name: "project",
  aliases: ["project-detail", "project-info"],
  description: "Show one project's workspace, session counts, and transcript location",
  inputSchema: ProjectArgsSchema,
  positionalKeys: ["target"],
  routes: { config: "project-config" },
  execute: project,
  examples: [
    "use-code-cli project my-project",
    "use-code-cli project /w/my-project",
    "use-code-cli project my-project --json",
  ],
};
