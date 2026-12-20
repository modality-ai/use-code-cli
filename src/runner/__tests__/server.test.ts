import { describe, expect, it } from "bun:test";
import { routeSegment } from "../../lib/web/web-routes";
import { layoutFilesFor, pageTitle, relDirFromFilePath } from "../server";

describe("routeSegment", () => {
  it("converts bracketed dir names to colon params", () => {
    expect(routeSegment("[name]")).toBe(":name");
    expect(routeSegment("[id]")).toBe(":id");
  });

  it("leaves normal names unchanged", () => {
    expect(routeSegment("api")).toBe("api");
    expect(routeSegment("sessions")).toBe("sessions");
  });

  it("does not transform partial brackets", () => {
    expect(routeSegment("a[name]")).toBe("a[name]");
    expect(routeSegment("[name")).toBe("[name");
    expect(routeSegment("name]")).toBe("name]");
  });

  it("handles empty brackets", () => {
    expect(routeSegment("[]")).toBe(":");
  });
});

describe("pageTitle", () => {
  it("uses the app name for the root route", () => {
    expect(pageTitle("/")).toBe("use-code-cli");
  });

  it("substitutes dynamic params into the route", () => {
    expect(pageTitle("/session/:name", { name: "use-code-cli-4e" })).toBe("session/use-code-cli-4e");
  });

  it("keeps the placeholder when a param is missing", () => {
    expect(pageTitle("/session/:name")).toBe("session/:name");
  });

  it("passes static routes through unchanged", () => {
    expect(pageTitle("/help")).toBe("help");
    expect(pageTitle("/tunnel")).toBe("tunnel");
  });
});

describe("relDirFromFilePath", () => {
  it("derives the web-relative dir for a src layout path", () => {
    expect(relDirFromFilePath("/repo/src/web/my/session/[name]/page.tsx")).toBe("my/session/[name]");
  });

  it("derives the web-relative dir for a dist layout path (no src segment)", () => {
    expect(relDirFromFilePath("/repo/dist/web/my/session/[name]/page.tsx")).toBe("my/session/[name]");
  });

  it("strips the trailing file name", () => {
    expect(relDirFromFilePath("/x/web/api/foo/route.ts")).toBe("api/foo");
  });

  it("keeps a nested web route dir", () => {
    expect(relDirFromFilePath("/repo/src/web/my/web/foo/page.tsx")).toBe("my/web/foo");
  });

  it("ignores a web segment in the path prefix", () => {
    expect(relDirFromFilePath("/home/web/repo/dist/web/my/sessions/page.js")).toBe("my/sessions");
  });

  it("returns an empty dir for a file directly under web", () => {
    expect(relDirFromFilePath("/repo/dist/web/page.js")).toBe("");
  });
});

describe("layoutFilesFor", () => {
  const layouts = new Map<string, string>([
    ["", "/web/layout.tsx"],
    ["my", "/web/my/layout.tsx"],
    ["my/addon", "/web/my/addon/layout.tsx"],
    ["my/session/[name]", "/web/my/session/[name]/layout.tsx"],
  ]);

  it("returns every layout from the root down to the page's dir, outermost first", () => {
    expect(layoutFilesFor("my/addon", layouts)).toEqual([
      "/web/layout.tsx",
      "/web/my/layout.tsx",
      "/web/my/addon/layout.tsx",
    ]);
  });

  it("skips dirs that have no layout", () => {
    expect(layoutFilesFor("my/empty/deep", layouts)).toEqual(["/web/layout.tsx", "/web/my/layout.tsx"]);
  });

  it("keeps the root layout alone for a root page", () => {
    expect(layoutFilesFor("", layouts)).toEqual(["/web/layout.tsx"]);
  });

  it("finds a layout under a dynamic [param] dir", () => {
    expect(layoutFilesFor("my/session/[name]", layouts)).toEqual([
      "/web/layout.tsx",
      "/web/my/layout.tsx",
      "/web/my/session/[name]/layout.tsx",
    ]);
  });
});
