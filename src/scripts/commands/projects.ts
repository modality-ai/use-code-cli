import { z } from "zod";
import type { CLICommand } from "modality-cli-kit";
import { formatTime, plural } from "../../lib/output/format";
import { countSchedulesByProject, readProjects, withScheduleCounts } from "../../lib/projects";
import { readActiveScheduleStore } from "../../lib/stores/schedule-store";
import { readSessions } from "../../lib/sessions";

const ProjectsArgsSchema = z.object({});

async function projects() {
  const [projects, live, schedule] = await Promise.all([
    readProjects(),
    readSessions(false),
    // A corrupt store pauses writes but still reads; a thrown error must not
    // take the project list down, so counts degrade to zero.
    readActiveScheduleStore().catch(() => null),
  ]);
  // One read of the store, then grouped by project path.
  const list = withScheduleCounts(projects, countSchedulesByProject(schedule?.entries ?? []));

  // A project is "active" when a live session runs in its workspace.
  const activeByCwd = new Map<string, number>();
  for (const session of live) {
    activeByCwd.set(session.cwd, (activeByCwd.get(session.cwd) ?? 0) + 1);
  }

  const rows = list.map((p) => ({ ...p, active: activeByCwd.get(p.cwd) ?? 0 }));

  const message = rows.length
    ? rows
        .map(
          (p) =>
            `${p.cwd}  ${plural(p.sessions, "session")}  ${p.active} active  updated=${formatTime(p.updatedAt) || "—"}`,
        )
        .join("\n")
    : "No projects found in ~/.claude/projects.";

  return {
    success: true,
    message,
    data: rows.map((p) => ({
      dir: p.dir,
      cwd: p.cwd,
      sessions: p.sessions,
      active: p.active,
      scheduleCount: p.scheduleCount ?? 0,
      updatedAt: p.updatedAt ? new Date(p.updatedAt).toISOString() : null,
    })),
  };
}

export const projectsCommand: CLICommand = {
  name: "projects",
  aliases: ["project-list"],
  description: "List Claude Code projects with their session counts and last activity",
  inputSchema: ProjectsArgsSchema,
  positionalKeys: [],
  execute: projects,
  examples: ["use-code-cli projects", "use-code-cli projects --json"],
};
