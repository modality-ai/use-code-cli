import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSelfOrigin, pageRouteTable, selfOriginsFor, sourceFolderFor, type SelfOrigins } from "../route-source";
import { matchRoute } from "../web-routes";
import { inTurn } from "../../__tests__/named-cases";

// The real route table of this checkout: the same discovery the server runs.
const WEB_DIR = new URL("../../../web", import.meta.url).pathname;
const routes = pageRouteTable(WEB_DIR);
const local: SelfOrigins = { origins: ["http://localhost:3000"], loopbackPorts: ["3000"] };
const folder = (url: string | null | undefined, self = local) => sourceFolderFor(url, { self, routes });

describe("matchRoute", () => {
  const table = ["/", "/my/projects", "/my/project/:name", "/my/:section", "/my/session/:name"];
  it("matchRoute", () => inTurn({
    "matches static routes exactly and dynamic segments to one non-empty segment": () => {
      expect(matchRoute("/my/projects", table)).toBe("/my/projects");
      expect(matchRoute("/my/project/%2FVolumes%2Fa", table)).toBe("/my/project/:name");
      expect(matchRoute("/my/project/", table)).toBe("/my/:section");
      expect(matchRoute("/", table)).toBe("/");
      expect(matchRoute("/my/project/a/b", table)).toBeNull();
    },
    "prefers the route with more static segments": () => {
      expect(matchRoute("/my/projects", ["/my/:section", "/my/projects"])).toBe("/my/projects");
    },
    "ignores a trailing slash": () => {
      expect(matchRoute("/my/projects/", table)).toBe("/my/projects");
    },
  }));
});

describe("sourceFolderFor (real route table)", () => {
  it("a page's URL maps to its source folder, on any loopback name or the tunnel", () => inTurn({
    "a project page resolves to the dynamic [name] folder, absolute with a trailing slash": () => {
      const f = folder("http://localhost:3000/my/project/%2FVolumes%2FGoldenSnake%2Fgit%2Fuse-code-cli");
      expect(f).toBe(`${WEB_DIR}/my/project/[name]/`);
      expect(f!.startsWith("/")).toBe(true);
    },
    "static routes map to their folders": () => {
      expect(folder("http://localhost:3000/my/projects")).toBe(`${WEB_DIR}/my/projects/`);
      expect(folder("http://localhost:3000/my/tunnel?x=1#y")).toBe(`${WEB_DIR}/my/tunnel/`);
    },
    "127.0.0.1 and [::1] on the same port count as localhost": () => {
      expect(folder("http://127.0.0.1:3000/my/projects")).toBe(`${WEB_DIR}/my/projects/`);
      expect(folder("http://[::1]:3000/my/projects")).toBe(`${WEB_DIR}/my/projects/`);
    },
    "the app's tunnel URL maps exactly like localhost": () => {
      const self: SelfOrigins = { origins: ["http://localhost:3000", "https://abc-def.trycloudflare.com"], loopbackPorts: ["3000"] };
      const path = "/my/project/%2FVolumes%2FGoldenSnake%2Fgit%2Fuse-code-cli";
      expect(folder(`https://abc-def.trycloudflare.com${path}`, self)).toBe(folder(`http://localhost:3000${path}`, self));
      expect(folder(`https://other.trycloudflare.com${path}`, self)).toBeNull();
    },
  }));
  it("another origin, another local port, an unmatched route or no URL => null", () => {
    expect(folder("https://example.com/my/projects")).toBeNull();
    expect(folder("http://localhost:4000/my/projects")).toBeNull();
    expect(folder("http://localhost:3000/my/no-such-page")).toBeNull();
    expect(folder("http://localhost:3000/my/api/see/capture")).toBeNull();
    expect(folder(undefined)).toBeNull();
    expect(folder(null)).toBeNull();
    expect(folder("")).toBeNull();
    expect(folder("not a url")).toBeNull();
  });
  it("a built server's dist/web folder points at the matching src/web folder when it exists", () => {
    const root = mkdtempSync(join(tmpdir(), "route-source-"));
    mkdirSync(join(root, "dist/web/my/projects"), { recursive: true });
    mkdirSync(join(root, "src/web/my/projects"), { recursive: true });
    writeFileSync(join(root, "dist/web/my/projects/page.js"), "");
    const table = new Map([["/my/projects", join(root, "dist/web/my/projects/page.js")]]);
    expect(sourceFolderFor("http://localhost:3000/my/projects", { self: local, routes: table })).toBe(join(root, "src/web/my/projects") + "/");
    const onlyDist = new Map([["/my/projects", "/nowhere/dist/web/my/projects/page.js"]]);
    expect(sourceFolderFor("http://localhost:3000/my/projects", { self: local, routes: onlyDist })).toBe("/nowhere/dist/web/my/projects/");
  });
});

describe("selfOriginsFor", () => {
  const req = (url: string) => new Request(url);
  const noLocal = () => { throw new Error("not registered"); };
  it("which origins count as this server", () => inTurn({
    "a localhost request counts its own origin and loopback port": () => {
      const self = selfOriginsFor(req("http://localhost:3000/my/api/see/capture"), { localUrl: noLocal, tunnelState: () => null });
      expect(self).toEqual({ origins: ["http://localhost:3000"], loopbackPorts: ["3000"] });
    },
    "the tunnel recorded for this server's port counts; one for another port does not": () => {
      const mine = selfOriginsFor(req("http://localhost:3000/x"), { localUrl: noLocal, tunnelState: () => ({ url: "https://mine.trycloudflare.com", owner: { port: "3000" } }) });
      expect(mine.origins).toEqual(["http://localhost:3000", "https://mine.trycloudflare.com"]);
      const other = selfOriginsFor(req("http://localhost:3000/x"), { localUrl: noLocal, tunnelState: () => ({ url: "https://other.trycloudflare.com", port: "4000" }) });
      expect(other.origins).toEqual(["http://localhost:3000"]);
    },
    "a request through the tunnel makes the tunnel's loopback port count, so a localhost tab still maps": () => {
      const self = selfOriginsFor(req("https://mine.trycloudflare.com/my/api/see/capture"), { localUrl: noLocal, tunnelState: () => ({ url: "https://mine.trycloudflare.com", port: "3000" }) });
      expect(isSelfOrigin(new URL("http://localhost:3000/my/projects"), self)).toBe(true);
      expect(isSelfOrigin(new URL("http://localhost:4000/my/projects"), self)).toBe(false);
    },
    "the registered local server's port counts even when the request came through the tunnel": () => {
      const self = selfOriginsFor(req("https://t.example.com/x"), { localUrl: () => "http://127.0.0.1:3100", tunnelState: () => null });
      expect(isSelfOrigin(new URL("http://localhost:3100/my/projects"), self)).toBe(true);
    },
  }));
});
