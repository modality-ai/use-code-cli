import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { projectRunErrorStatus, resolveProject, runProjectCommand } from "../project-run";
import type { ProjectInfo } from "../projects";
import { named } from "./named-cases";

const projectStore: { projects: ProjectInfo[] } = { projects: [] };

const fakeReadProjects = async () => projectStore.projects;

describe("resolveProject", () => {
  it("resolves a known project or a directory on disk, else says why not", async () => {
    await named("resolves a known project by name", async () => {
      projectStore.projects = [{ dir: "proj", cwd: "/tmp", sessions: 1, updatedAt: 1 }];
      const res = await resolveProject("proj", { readProjects: fakeReadProjects });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.proj.cwd).toBe("/tmp");
    });
    await named("reports ambiguity when multiple projects match", async () => {
      projectStore.projects = [
        { dir: "a", cwd: "/a/proj", sessions: 1, updatedAt: 1 },
        { dir: "b", cwd: "/x/proj", sessions: 1, updatedAt: 1 },
      ];
      const res = await resolveProject("proj", { readProjects: fakeReadProjects });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.message).toContain("ambiguous");
    });
    await named("falls back to an existing directory on disk", async () => {
      projectStore.projects = [];
      const dir = join(tmpHome2(), "workdir");
      mkdirSync(dir, { recursive: true });
      const res = await resolveProject(dir, { readProjects: fakeReadProjects });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.proj.cwd).toBe(dir);
    });
    await named("returns an error when nothing matches", async () => {
      projectStore.projects = [];
      const res = await resolveProject("/no/such/dir/xyz", { readProjects: fakeReadProjects });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.message).toContain("No project matches");
    });
  });
});

describe("projectRunErrorStatus", () => {
  it("maps known command failures to HTTP statuses", () => {
    expect(projectRunErrorStatus("Command required. Usage: ...")).toBe(400);
    expect(projectRunErrorStatus("too many live jobs; wait for one to finish")).toBe(429);
    expect(projectRunErrorStatus('"x" is ambiguous; use a full path')).toBe(409);
    expect(projectRunErrorStatus('No project matches "x".')).toBe(404);
    expect(projectRunErrorStatus("boom")).toBe(500);
  });
});

function tmpHome2() {
  return mkdtempSync(join(tmpdir(), "pr-"));
}

describe("runProjectCommand foreground", () => {
  it("concatenates multi-chunk output in order", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pr-run-"));
    try {
      let registeredMeta: Record<string, unknown> | undefined;
      const result = await runProjectCommand(
        { target: dir, cmd: "printf 'ab'; printf 'cd'", detach: false, keepAlive: false },
        {
          spawnPtyImpl: (_cmd, _cwd, onData) => {
            onData?.(Buffer.from("ab"));
            onData?.(Buffer.from("cd"));
            return {
              pid: 4242,
              exited: Promise.resolve(0),
              terminal: { unref() {} },
              unref() {},
            } as any;
          },
          registerJobImpl: async (_proc, _log, meta) => {
            registeredMeta = meta as Record<string, unknown> | undefined;
            return "job-test-1";
          },
        },
      );
      expect(result.success).toBe(true);
      expect(result.message).toContain("abcd");
      expect(result.message).toContain("[exit code: 0]");
      expect(result.data).toEqual({ cwd: dir, jobId: "job-test-1", exitCode: 0 });
      expect(registeredMeta?.background).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
