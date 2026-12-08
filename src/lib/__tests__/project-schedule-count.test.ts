import { describe, expect, it } from "bun:test";
import {
  countSchedulesByProject,
  normalizeProjectPath,
  withScheduleCounts,
} from "../projects";

describe("normalizeProjectPath", () => {
  it("drops trailing slashes", () => {
    expect(normalizeProjectPath("/w/app")).toBe("/w/app");
    expect(normalizeProjectPath("/w/app/")).toBe("/w/app");
    expect(normalizeProjectPath("/w/app///")).toBe("/w/app");
  });

  it("keeps a root path intact", () => {
    expect(normalizeProjectPath("/")).toBe("/");
  });
});

describe("countSchedulesByProject", () => {
  it("counts many entries for one project and skips trashed ones", () => {
    const counts = countSchedulesByProject([
      { project: "/w/app" },
      { project: "/w/app" },
      { project: "/w/app", deletedAt: "2026-01-01T00:00:00Z" },
      { project: "/w/other" },
    ]);
    expect(counts.get("/w/app")).toBe(2);
    expect(counts.get("/w/other")).toBe(1);
  });

  it("normalizes trailing slashes when grouping", () => {
    const counts = countSchedulesByProject([
      { project: "/w/app/" },
      { project: "/w/app" },
    ]);
    expect(counts.get("/w/app")).toBe(2);
    expect(counts.size).toBe(1);
  });

  it("returns no entries when the store is empty", () => {
    expect(countSchedulesByProject([]).size).toBe(0);
  });
});

describe("withScheduleCounts", () => {
  const projects = [
    { cwd: "/w/app", dir: "app", sessions: 1, updatedAt: 10 },
    { cwd: "/w/none", dir: "none", sessions: 1, updatedAt: 5 },
  ];

  it("sets 0 for projects without schedules and N for projects with many", () => {
    const counts = countSchedulesByProject([
      { project: "/w/app" },
      { project: "/w/app/" },
    ]);
    const rows = withScheduleCounts(projects, counts);
    expect(rows[0]?.scheduleCount).toBe(2);
    expect(rows[1]?.scheduleCount).toBe(0);
  });

  it("does not mutate the input projects", () => {
    withScheduleCounts(projects, new Map([["/w/app", 3]]));
    expect(projects[0]).not.toHaveProperty("scheduleCount");
  });

  it("matches entries stored with the encoded dir name during the transition", () => {
    // Real stored shape: project is the encoded Claude dir, not the cwd.
    const stored = [
      { cwd: "/Volumes/GoldenSnake/git/use-stock", dir: "-Volumes-GoldenSnake-git-use-stock", sessions: 1, updatedAt: 1 },
      { cwd: "/Volumes/GoldenSnake/git/use-code-cli", dir: "-Volumes-GoldenSnake-git-use-code-cli", sessions: 1, updatedAt: 2 },
    ];
    const counts = countSchedulesByProject([{ project: "-Volumes-GoldenSnake-git-use-stock" }]);
    const rows = withScheduleCounts(stored, counts);
    expect(rows[0]?.scheduleCount).toBe(1);
    expect(rows[1]?.scheduleCount).toBe(0);
  });

  it("adds cwd and encoded-dir matches instead of dropping either", () => {
    const stored = [{ cwd: "/w/app", dir: "-w-app", sessions: 1, updatedAt: 1 }];
    const counts = countSchedulesByProject([{ project: "/w/app/" }, { project: "-w-app" }]);
    expect(withScheduleCounts(stored, counts)[0]?.scheduleCount).toBe(2);
  });
});

describe("withScheduleCounts when cwd falls back to dir", () => {
  it("counts a key shared by cwd and dir once", () => {
    const dir = "-w-app";
    const [project] = withScheduleCounts(
      [{ dir, cwd: dir, sessions: 1, updatedAt: 0 }],
      countSchedulesByProject([{ project: dir }]),
    );
    expect(project!.scheduleCount).toBe(1);
  });
});
