import { describe, expect, it } from "bun:test";
import { projectDeleteCommand } from "../project-delete";
import type { ProjectDeleteArgs } from "../project-delete";
import { named } from "../../../lib/__tests__/named-cases";

describe("project-delete", () => {
  it("refuses without --yes and keeps the project and its trust", async () => {
    const proj = { dir: "w-my-project", cwd: "/w/my-project", sessions: 2, updatedAt: Date.now() } as any;
    const touched: string[] = [];
    const result = await projectDeleteCommand.create!({
      readProjects: async () => [proj],
      readSessions: async () => [],
      existsSync: () => true,
      stat: async () => ({ isDirectory: () => true }),
      projectsDir: "/tmp/fake-projects",
      rm: async (p) => { touched.push(`rm ${p}`); },
      forgetProjectConfig: async () => { touched.push("forget"); return { removed: [], expiredAncestors: [], configPath: "/tmp/.claude.json", dryRun: false, key: "k" }; },
    })({ target: "my-project", yes: false } as ProjectDeleteArgs);

    expect(result.success).toBe(false);
    expect(result.message).toContain("without --yes");
    expect(touched.filter((t) => t.startsWith("rm"))).toEqual([]);
  });

  it("--yes deletes the directory of the project named by path, suffix, or an existing folder", async () => {
    await named("deletes the whole project directory with --yes", async () => {
      const proj = { dir: "w-my-project", cwd: "/w/my-project", sessions: 2, updatedAt: Date.now() } as any;
      const rmCalls: { path: string; opts: { recursive: boolean; force: boolean } }[] = [];
      const result = await projectDeleteCommand.create!({
          readProjects: async () => [proj],
          readSessions: async () => [],
          existsSync: () => true,
          stat: async () => ({ isDirectory: () => true }),
          projectsDir: "/tmp/fake-projects",
          rm: async (p, opts) => { rmCalls.push({ path: p, opts }); },
          forgetProjectConfig: async () => ({ removed: [], expiredAncestors: [], configPath: "/tmp/.claude.json", dryRun: false, key: "/tmp/fake-projects/w-my-project" }),
        })({ target: "/w/my-project", yes: true } as ProjectDeleteArgs);

      expect(result.success).toBe(true);
      expect(rmCalls.length).toBe(1);
      expect(rmCalls[0]!.path).toBe("/tmp/fake-projects/w-my-project");
    });
    await named("accepts a unique workspace-path suffix", async () => {
      const proj = { dir: "Users-me-workspace-my-project", cwd: "/Users/me/workspace/my-project", sessions: 1, updatedAt: Date.now() } as any;
      const result = await projectDeleteCommand.create!({
          readProjects: async () => [proj],
          readSessions: async () => [],
          existsSync: () => true,
          stat: async () => ({ isDirectory: () => true }),
          projectsDir: "/tmp/fake-projects",
          rm: async () => {},
          forgetProjectConfig: async () => ({ removed: [], expiredAncestors: [], configPath: "/tmp/.claude.json", dryRun: false, key: "/tmp/fake-projects/w-my-project" }),
        })({ target: "workspace/my-project", yes: true } as ProjectDeleteArgs);

      expect(result.success).toBe(true);
    });
    await named("resets an existing folder whose transcripts are already gone", async () => {
      const candidate = "/tmp/existing-folder";
      const result = await projectDeleteCommand.create!({
          readProjects: async () => [],
          readSessions: async () => [],
          existsSync: () => true,
          stat: async () => ({ isDirectory: () => true }),
          projectsDir: "/tmp/fake-projects",
          rm: async () => {},
          forgetProjectConfig: async () => ({ removed: [candidate], expiredAncestors: [], configPath: "/tmp/.claude.json", dryRun: false, key: "/tmp/fake-projects/w-my-project" }),
        })({ target: candidate, yes: true } as ProjectDeleteArgs);

      expect(result.success).toBe(true);
      expect(result.message).toContain("(0 sessions)");
    });
  });

  it("says which trust entries were reset, inherited ones included, or that there were none", async () => {
    await named("resets the project's trust entry and preserves other config", async () => {
      const proj = { dir: "w-my-project", cwd: "/w/my-project", sessions: 2, updatedAt: Date.now() } as any;
      const result = await projectDeleteCommand.create!({
          readProjects: async () => [proj],
          readSessions: async () => [],
          existsSync: () => true,
          stat: async () => ({ isDirectory: () => true }),
          projectsDir: "/tmp/fake-projects",
          rm: async () => {},
          forgetProjectConfig: async () => ({ removed: ["/w/my-project"], expiredAncestors: [], configPath: "/tmp/.claude.json", dryRun: false, key: "/tmp/fake-projects/w-my-project" }),
        })({ target: "/w/my-project", yes: true } as ProjectDeleteArgs);

      expect(result.success).toBe(true);
      expect(result.message).toContain("Reset trust config for /w/my-project");
    });
    await named("clears inherited trust on ancestors so the prompt returns", async () => {
      const proj = { dir: "w-alpha", cwd: "/w/alpha", sessions: 1, updatedAt: Date.now() } as any;
      const result = await projectDeleteCommand.create!({
          readProjects: async () => [proj],
          readSessions: async () => [],
          existsSync: () => true,
          stat: async () => ({ isDirectory: () => true }),
          projectsDir: "/tmp/fake-projects",
          rm: async () => {},
          forgetProjectConfig: async () => ({ removed: ["/w/alpha"], expiredAncestors: ["/w"], configPath: "/tmp/.claude.json", dryRun: false, key: "/tmp/fake-projects/w-my-project" }),
        })({ target: "/w/alpha", yes: true } as ProjectDeleteArgs);

      expect(result.success).toBe(true);
      expect(result.message).toContain("Cleared inherited trust");
      expect(result.message).toContain("/w");
    });
    await named("deletes without a config file", async () => {
      const proj = { dir: "w-alpha", cwd: "/w/alpha", sessions: 1, updatedAt: Date.now() } as any;
      const result = await projectDeleteCommand.create!({
          readProjects: async () => [proj],
          readSessions: async () => [],
          existsSync: () => true,
          stat: async () => ({ isDirectory: () => true }),
          projectsDir: "/tmp/fake-projects",
          rm: async () => {},
          forgetProjectConfig: async () => ({ removed: [], expiredAncestors: [], configPath: "/tmp/.claude.json", dryRun: false, key: "/tmp/fake-projects/w-my-project" }),
        })({ target: "/w/alpha", yes: true } as ProjectDeleteArgs);

      expect(result.success).toBe(true);
      expect(result.message).toContain("No Claude Code trust config entry to reset");
    });
  });

  it("--keep-config preserves the trust entry", async () => {
    const proj = { dir: "w-my-project", cwd: "/w/my-project", sessions: 1, updatedAt: Date.now() } as any;
    let forgot = 0;
    const result = await projectDeleteCommand.create!({
      readProjects: async () => [proj],
      readSessions: async () => [],
      existsSync: () => true,
      stat: async () => ({ isDirectory: () => true }),
      projectsDir: "/tmp/fake-projects",
      rm: async () => {},
      forgetProjectConfig: async () => { forgot++; return { removed: [], expiredAncestors: [], configPath: "/tmp/.claude.json", dryRun: false, key: "k" }; },
    })({ target: "/w/my-project", yes: true, "keep-config": true } as ProjectDeleteArgs);

    expect(result.success).toBe(true);
    expect(result.message).toContain("Kept Claude Code trust config");
    expect(forgot).toBe(0);
  });

  it("refuses while a live session runs there, unless --force", async () => {
    const proj = { dir: "w-alpha", cwd: "/w/alpha", sessions: 1, updatedAt: Date.now() } as any;
    const session = { cwd: "/w/alpha" } as any;
    const deps = {
      readProjects: async () => [proj],
      readSessions: async () => [session],
      existsSync: () => true,
      stat: async () => ({ isDirectory: () => true }),
      projectsDir: "/tmp/fake-projects",
      rm: async () => {},
      forgetProjectConfig: async () => ({ removed: [], expiredAncestors: [], configPath: "/tmp/.claude.json", dryRun: false, key: "/tmp/fake-projects/w-my-project" }),
    };

    const blocked = await projectDeleteCommand.create!(deps)({ target: "/w/alpha", yes: true } as ProjectDeleteArgs);
    expect(blocked.success).toBe(false);
    expect(blocked.message).toContain("1 active session");

    const forced = await projectDeleteCommand.create!(deps)({ target: "/w/alpha", yes: true, force: true } as ProjectDeleteArgs);
    expect(forced.success).toBe(true);
    expect(forced.message).toContain("may restore its config entry");
  });

  it("--dry-run reports both deletions without changing anything", async () => {
    const proj = { dir: "w-alpha", cwd: "/w/alpha", sessions: 1, updatedAt: Date.now() } as any;
    const session = { cwd: "/w/alpha" } as any;
    const rmCalls: any[] = [];
    const result = await projectDeleteCommand.create!({
        readProjects: async () => [proj],
        readSessions: async () => [session],
        existsSync: () => true,
        stat: async () => ({ isDirectory: () => true }),
        projectsDir: "/tmp/fake-projects",
        rm: async (p: any, opts: any) => { rmCalls.push({ p, opts }); },
        forgetProjectConfig: async () => ({ removed: ["/w/alpha"], expiredAncestors: ["/w"], configPath: "/tmp/.claude.json", dryRun: true, key: "/tmp/fake-projects/w-my-project" }),
      })({ target: "/w/alpha", "dry-run": true } as ProjectDeleteArgs);

    expect(result.success).toBe(true);
    expect(result.message).toContain("Would delete /w/alpha (1 session)");
    expect(result.message).toContain("Would reset trust config for /w/alpha");
    expect(result.message).toContain("Would clear inherited trust for /w");
    expect(result.message).toContain("--force would be required");
    expect(rmCalls.length).toBe(0);
  });

  it("an unknown or ambiguous target deletes nothing and lists the choices", async () => {
    await named("reports an unknown target and lists alternatives", async () => {
      const projects = [{ dir: "w-alpha", cwd: "/w/alpha", sessions: 1, updatedAt: Date.now() } as any];
      const result = await projectDeleteCommand.create!({ readProjects: async () => projects, existsSync: () => false })({ target: "nope" } as ProjectDeleteArgs);

      expect(result.success).toBe(false);
      expect(result.message).toContain('No project matches "nope"');
      expect(result.message).toContain("use-code-cli projects");
    });
    await named("refuses an ambiguous basename and names the candidates", async () => {
      const proj1 = { dir: "w-a-app", cwd: "/w/a/app", sessions: 1, updatedAt: Date.now() } as any;
      const proj2 = { dir: "w-b-app", cwd: "/w/b/app", sessions: 1, updatedAt: Date.now() } as any;
      const result = await projectDeleteCommand.create!({ readProjects: async () => [proj1, proj2] })({ target: "app" } as ProjectDeleteArgs);

      expect(result.success).toBe(false);
      expect(result.message).toContain("ambiguous");
      expect(result.message).toContain("/w/a/app");
      expect(result.message).toContain("/w/b/app");
    });
  });
});
