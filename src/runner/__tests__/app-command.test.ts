import { describe, expect, it } from "bun:test";
import { tmpdir } from "node:os";
import { testBuildNotice } from "../app-command";

describe("a test build", () => {
  const program = "/Applications/Test App.app/Contents/MacOS/use-code-cli";
  const notice = (id: string, home?: string) => testBuildNotice(id, home, "/Users/someone", program);

  it("does not run on the real home folder and says how to open it", () => {
    for (const home of ["", "/Users/someone"]) {
      expect(notice("dev.test", home)).toContain("open --env HOME=/private/tmp/ucc-test '/Applications/Test App.app'");
    }
  });

  it("runs with another home folder, and the real app runs everywhere", () => {
    expect(notice("dev.test", tmpdir())).toBeNull();
    expect(notice("dev.use-code-cli.app", "/Users/someone")).toBeNull();
  });
});
