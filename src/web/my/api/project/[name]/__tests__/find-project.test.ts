import { describe, expect, it } from "bun:test";
import { findProject, type ProjectInfo } from "../../../../../../lib/projects";
import { eachCase } from "../../../../../../lib/__tests__/named-cases";

const projects: ProjectInfo[] = [
  { cwd: "/a/use-code-cli", dir: "use-code-cli", sessions: 0, updatedAt: 0 },
  { cwd: "/b/demo", dir: "demo", sessions: 0, updatedAt: 0 },
  { cwd: "/c/other/deep-demo", dir: "deep-demo", sessions: 0, updatedAt: 0 },
];

describe("findProject", () => {
  it("matches the cwd, then the basename, then the end of the path; else nothing", () => {
    eachCase<[target: string, first: string | undefined]>({
      "exact cwd": ["/a/use-code-cli", "/a/use-code-cli"],
      basename: ["demo", "/b/demo"],
      "end of the path": ["deep-demo", "/c/other/deep-demo"],
      "no match": ["nope", undefined],
      "empty name": ["", undefined],
    }, ([target, first]) => expect(findProject(projects, target)[0]?.cwd).toBe(first));
    expect(findProject([], "demo")).toEqual([]);
  });
});
