import { describe, expect, it } from "bun:test";
import { loadData } from "../page";

const identity = async (value: string) => value;

describe("schedule add route", () => {
  it("reads the project query param", async () => {
    const data = await loadData({
      request: new Request("http://localhost/my/schedule/add?project=my%2Frepo"),
      resolveProject: identity,
    });
    expect(data.project).toBe("my/repo");
  });

  it("leaves the project unset when the query param is missing", async () => {
    const data = await loadData({ request: new Request("http://localhost/my/schedule/add"), resolveProject: identity });
    expect(data.project).toBeUndefined();
  });

  it("stores the canonical cwd when the link carries the encoded dir", async () => {
    const seen: string[] = [];
    const data = await loadData({
      request: new Request(
        "http://localhost/my/schedule/add?project=-Volumes-GoldenSnake-git-use-stock",
      ),
      resolveProject: async (value) => {
        seen.push(value);
        return "/Volumes/GoldenSnake/git/use-stock";
      },
    });
    expect(seen).toEqual(["-Volumes-GoldenSnake-git-use-stock"]);
    expect(data.project).toBe("/Volumes/GoldenSnake/git/use-stock");
  });
});
