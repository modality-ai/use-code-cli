import { describe, expect, it } from "bun:test";
import { routeSegment } from "../../lib/web/web-routes";
import { layoutFilesFor, pageTitle, relDirFromFilePath } from "../server";
import { inTurn } from "../../lib/__tests__/named-cases";

describe("routeSegment", () => {
  it("routeSegment: a whole [bracketed] name becomes a :param, nothing else does", () => inTurn({
    "converts bracketed dir names to colon params": () => {
      expect(routeSegment("[name]")).toBe(":name");
      expect(routeSegment("[id]")).toBe(":id");
    },
    "leaves normal names unchanged": () => {
      expect(routeSegment("api")).toBe("api");
      expect(routeSegment("sessions")).toBe("sessions");
    },
    "does not transform partial brackets": () => {
      expect(routeSegment("a[name]")).toBe("a[name]");
      expect(routeSegment("[name")).toBe("[name");
      expect(routeSegment("name]")).toBe("name]");
    },
    "handles empty brackets": () => {
      expect(routeSegment("[]")).toBe(":");
    },
  }));
});

describe("pageTitle", () => {
  it("pageTitle: the app name, or the route with its params filled in", () => inTurn({
    "uses the app name for the root route": () => {
      expect(pageTitle("/")).toBe("use-code-cli");
    },
    "substitutes dynamic params into the route": () => {
      expect(pageTitle("/session/:name", { name: "use-code-cli-4e" })).toBe("session/use-code-cli-4e");
    },
    "keeps the placeholder when a param is missing": () => {
      expect(pageTitle("/session/:name")).toBe("session/:name");
    },
    "passes static routes through unchanged": () => {
      expect(pageTitle("/help")).toBe("help");
      expect(pageTitle("/tunnel")).toBe("tunnel");
    },
  }));
});

describe("relDirFromFilePath", () => {
  it("relDirFromFilePath: the page's dir below the last web root, src or dist", () => inTurn({
    "derives the web-relative dir for a src layout path": () => {
      expect(relDirFromFilePath("/repo/src/web/my/session/[name]/page.tsx")).toBe("my/session/[name]");
    },
    "derives the web-relative dir for a dist layout path (no src segment)": () => {
      expect(relDirFromFilePath("/repo/dist/web/my/session/[name]/page.tsx")).toBe("my/session/[name]");
    },
    "strips the trailing file name": () => {
      expect(relDirFromFilePath("/x/web/api/foo/route.ts")).toBe("api/foo");
    },
    "keeps a nested web route dir": () => {
      expect(relDirFromFilePath("/repo/src/web/my/web/foo/page.tsx")).toBe("my/web/foo");
    },
    "ignores a web segment in the path prefix": () => {
      expect(relDirFromFilePath("/home/web/repo/dist/web/my/sessions/page.js")).toBe("my/sessions");
    },
    "returns an empty dir for a file directly under web": () => {
      expect(relDirFromFilePath("/repo/dist/web/page.js")).toBe("");
    },
  }));
});

describe("layoutFilesFor", () => {
  const layouts = new Map<string, string>([
    ["", "/web/layout.tsx"],
    ["my", "/web/my/layout.tsx"],
    ["my/addon", "/web/my/addon/layout.tsx"],
    ["my/session/[name]", "/web/my/session/[name]/layout.tsx"],
  ]);

  it("layoutFilesFor: every layout from the root down to the page's dir", () => inTurn({
    "returns every layout from the root down to the page's dir, outermost first": () => {
      expect(layoutFilesFor("my/addon", layouts)).toEqual([
        "/web/layout.tsx",
        "/web/my/layout.tsx",
        "/web/my/addon/layout.tsx",
      ]);
    },
    "skips dirs that have no layout": () => {
      expect(layoutFilesFor("my/empty/deep", layouts)).toEqual(["/web/layout.tsx", "/web/my/layout.tsx"]);
    },
    "keeps the root layout alone for a root page": () => {
      expect(layoutFilesFor("", layouts)).toEqual(["/web/layout.tsx"]);
    },
    "finds a layout under a dynamic [param] dir": () => {
      expect(layoutFilesFor("my/session/[name]", layouts)).toEqual([
        "/web/layout.tsx",
        "/web/my/layout.tsx",
        "/web/my/session/[name]/layout.tsx",
      ]);
    },
  }));
});
