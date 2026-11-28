import { z } from "zod";
import type { CLICommand } from "modality-cli-kit";
import { listJobs, stopJob, type StopJobDeps } from "../../lib/pty";

const ProjectPsArgsSchema = z.object({
  target: z
    .string()
    .min(1)
    .optional()
    .describe("Job id to stop when --stop is set"),
  stop: z
    .boolean()
    .optional()
    .default(false)
    .describe("Stop the job matching <jobId> with SIGTERM, escalating to SIGKILL if needed"),
});

type ProjectPsArgs = z.infer<typeof ProjectPsArgsSchema>;

interface ProjectPsDeps extends StopJobDeps {
  listJobs?: typeof listJobs;
}

async function projectPs(args: ProjectPsArgs, deps?: ProjectPsDeps) {
  if (args.stop) {
    const jobId = String(args.target ?? "").trim();
    if (!jobId) {
      return { success: false, message: "jobId required for --stop", data: { statusCode: 400 } };
    }
    const result = await stopJob(jobId, deps);
    if (!result.ok) {
      const statusCode = result.reason === "not-found" ? 404 : result.reason === "exited" ? 409 : 500;
      return { success: false, message: result.message, data: { statusCode } };
    }
    return {
      success: true,
      message: `Stopped job ${result.jobId} (pid ${result.pid}).`,
      data: { jobId: result.jobId, pid: result.pid, statusCode: 200 },
    };
  }

  const jobs = await (deps?.listJobs ?? listJobs)();
  const lines = jobs.map(
    (j) => `${j.jobId}\t${j.pid}\t${j.status}\t${j.cwd ?? ""}\t${j.log ?? ""}`,
  );
  const message = jobs.length ? lines.join("\n") : "No background jobs.";
  return { success: true, message, data: jobs };
}

export const projectPsCommand: CLICommand<ProjectPsDeps, ProjectPsArgs, any> = {
  name: "project-ps",
  aliases: ["project-ps"],
  description: "List known background PTY jobs, or stop one with <jobId> --stop",
  inputSchema: ProjectPsArgsSchema,
  positionalKeys: ["target"],
  execute: (args) => projectPs(args),
  create: (deps) => (args) => projectPs(args, deps),
  examples: [
    "use-code-cli project-ps",
    "use-code-cli project-ps pty-1-12345 --stop",
  ],
};
