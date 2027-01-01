import { describe, expect, it } from "bun:test";
import { describeProjects, findProject } from "../projects";
import { homeDir } from "../state-paths";
import { named } from "./named-cases";

const projects = [
  { cwd: "/a/use-code-cli", dir: "use-code-cli", sessions: 1, updatedAt: 10 },
  { cwd: "/b/demo", dir: "demo", sessions: 2, updatedAt: 20 },
  { cwd: "/c/other/deep-demo", dir: "deep-demo", sessions: 1, updatedAt: 30 },
];

describe("findProject", () => {
  it("matches the cwd, then the dir, then the end of the path, else nothing", async () => {
    await named("matches exact cwd", async () => {
      const res = findProject(projects, "/a/use-code-cli");
      expect(res).toHaveLength(1);
      expect(res[0]?.dir).toBe("use-code-cli");
    });
    await named("falls back to dir match", async () => {
      const res = findProject(projects, "demo");
      expect(res).toHaveLength(1);
      expect(res[0]?.cwd).toBe("/b/demo");
    });
    await named("falls back to trailing-path suffix match", async () => {
      const res = findProject(projects, "deep-demo");
      expect(res).toHaveLength(1);
      expect(res[0]?.cwd).toBe("/c/other/deep-demo");
    });
    await named("returns empty when nothing matches", async () => {
      expect(findProject(projects, "nope")).toEqual([]);
      expect(findProject([], "demo")).toEqual([]);
    });
    await named("returns empty for empty target", async () => {
      expect(findProject(projects, "")).toEqual([]);
    });
  });

  it("matches the path that a ~ or relative target resolves to", () => {
    const home = { cwd: `${homeDir()}/work/app`, dir: "home-app", sessions: 3, updatedAt: 40 };
    const here = { cwd: `${process.cwd()}/nested`, dir: "here", sessions: 1, updatedAt: 50 };
    expect(findProject([...projects, home, here], "~/work/app")).toEqual([home]);
    expect(findProject([...projects, home, here], "./nested")).toEqual([here]);
  });

  it("records of one workspace collapse: sessions add up, the schedule count does not", async () => {
    await named("collapses duplicate records resolving to the same workspace", async () => {
      const dupes = [
        { cwd: "/a/use-code-cli", dir: "use-code-cli", sessions: 1, updatedAt: 10 },
        { cwd: "/a/use-code-cli", dir: "use-code-cli-2", sessions: 2, updatedAt: 20 },
      ];
      const res = findProject(dupes, "use-code-cli");
      expect(res).toHaveLength(1);
      expect(res[0]?.sessions).toBe(3);
      expect(res[0]?.updatedAt).toBe(20);
    });
    await named("keeps the max scheduleCount when collapsing duplicates", async () => {
      // Duplicates share one cwd, so each already carries the full count; the
      // merge must not double it.
      const dupes = [
        { cwd: "/a/use-code-cli", dir: "use-code-cli", sessions: 1, updatedAt: 10, scheduleCount: 3 },
        { cwd: "/a/use-code-cli", dir: "use-code-cli-2", sessions: 2, updatedAt: 20, scheduleCount: 3 },
      ];
      const res = findProject(dupes, "use-code-cli");
      expect(res[0]?.scheduleCount).toBe(3);
    });
  });
});

describe("describeProjects", () => {
  it("renders candidate projects", () => {
    const out = describeProjects([projects[1]!]);
    expect(out).toContain("/b/demo");
    expect(out).toContain("2 sessions");
  });
});
