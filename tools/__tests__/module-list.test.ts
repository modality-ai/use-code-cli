import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildIdOf, compileArgs, entrySource, newerThanBuild, withVisibleRequire } from "../build-exe";
import { collectModules, moduleListSource } from "../module-list";

const parent = mkdtempSync(join(tmpdir(), "ucc-module-list-"));
afterAll(() => rmSync(parent, { recursive: true, force: true }));

let root = "";
const write = (path: string, text = "export default 1;\n") => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const writeManifest = (pages: Record<string, string>) =>
  write("public/dist/server-tree.json", JSON.stringify({
    routes: { help: [{ file: "src/web/help/Box.client.tsx", exports: ["default"] }] },
    clients: [{ file: "src/lib/web/Link.tsx", exports: ["Link"] }],
    pages,
  }));

beforeEach(() => {
  root = mkdtempSync(join(parent, "case-"));
  const modules = ["web/help/page", "web/help/Box.client", "web/layout", "web/my/api/ping/route", "lib/web/Link", "scripts/scheduler-tasks/second", "scripts/scheduler-second/prune"];
  for (const path of modules) {
    write(`src/${path}.tsx`.replace(/(scripts.*)\.tsx$/, "$1.ts"));
    write(`dist/${path}.js`);
  }
  write("dist/runner/server.js");
  write("src/web/help/unlisted-helper.ts");
  write("src/web/help/__tests__/page.tsx");
  writeManifest({ help: "server-tree" });
});

describe("collectModules", () => {
  it("lists pages, layouts, routes, tasks and the client files of server-tree pages", () => {
    expect(collectModules(root)).toEqual([
      "lib/web/Link.js",
      "scripts/scheduler-second/prune.js",
      "scripts/scheduler-tasks/second.js",
      "web/help/Box.client.js",
      "web/help/page.js",
      "web/layout.js",
      "web/my/api/ping/route.js",
    ]);
  });

  it("fails when src/ has a module that dist/ lacks", () => {
    write("src/web/my/api/pong/route.ts");
    expect(() => collectModules(root)).toThrow("web/my/api/pong/route is in src/ but not in dist/");
  });

  it("fails when dist/ still has a module that src/ dropped", () => {
    unlinkSync(join(root, "src/scripts/scheduler-second/prune.ts"));
    expect(() => collectModules(root)).toThrow("scripts/scheduler-second/prune is in dist/ but not in src/");
  });

  it("fails when the client build does not know a page", () => {
    writeManifest({});
    expect(() => collectModules(root)).toThrow("page help is not in server-tree.json");
  });

  it("fails when a client file is missing from dist/, and when there is no build", () => {
    unlinkSync(join(root, "dist/web/help/Box.client.js"));
    expect(() => collectModules(root)).toThrow(/Box\.client\.tsx not found/);
    unlinkSync(join(root, "dist/runner/server.js"));
    expect(() => collectModules(root)).toThrow(/run bun run build first/);
  });
});

describe("build checks", () => {
  beforeEach(() => {
    for (const path of ["public/dist/client-manifest.json", "dist/runner/cli.js", "DESIGN.md", "src/SKILL.mdx", "src/references/a.md"]) write(path);
  });
  const touch = (path: string, seconds: number) => utimesSync(join(root, path), seconds, seconds);

  it("names a source file that changed after the build, but not a test or a skill text", () => {
    const built = Date.now() / 1000 + 30;
    for (const path of ["public/dist/client-manifest.json", "dist/runner/server.js", "dist/runner/cli.js"]) touch(path, built);
    const later = built + 30;
    touch("src/web/help/__tests__/page.tsx", later);
    touch("src/SKILL.mdx", later);
    expect(newerThanBuild(root)).toBeUndefined();
    touch("src/web/layout.tsx", later);
    expect(newerThanBuild(root)).toBe("src/web/layout.tsx");
  });

  it("the build id changes with the contents and not with the time", () => {
    const before = buildIdOf(root);
    touch("DESIGN.md", 1000);
    expect(buildIdOf(root)).toBe(before);
    write("src/references/a.md", "new text");
    expect(buildIdOf(root)).not.toBe(before);
  });
});

describe("generated sources", () => {
  it("the list imports each module by a fixed path", () => {
    expect(moduleListSource(["web/my/[id]/page.js"], "../../dist")).toBe(
      'export const modules = {\n  "web/my/[id]/page.js": () => import("../../dist/web/my/[id]/page.js"),\n};\n',
    );
  });

  it("the entry sets the list before it imports the server", () => {
    const source = entrySource("../../dist");
    expect(source.indexOf("setModuleList(modules)")).toBeLessThan(source.indexOf("runner/exe.js"));
    expect(source).toContain('await import("../../dist/runner/exe.js")');
  });

  it("removes the line that hides require from the compiler, and nothing else", () => {
    expect(withVisibleRequire('var {require}=import.meta;import { a } from "a";\nrequire("b");')).toBe('import { a } from "a";\nrequire("b");');
    expect(withVisibleRequire('import { a } from "a";')).toBe('import { a } from "a";');
  });

  it("the transpiler still starts such a file with that line", async () => {
    write("src/uses-require.ts", 'import { join } from "node:path";\nexport const load = () => [join("a"), require("b")];\n');
    const args = ["build", "src/uses-require.ts", "--no-bundle", "--target=bun", "--outdir", "out", "--root", "src"];
    expect(await Bun.spawn([process.execPath, ...args], { cwd: root, stdio: ["ignore", "ignore", "ignore"] }).exited).toBe(0);
    const built = await Bun.file(join(root, "out/uses-require.js")).text();
    expect(built).toContain("import.meta");
    expect(withVisibleRequire(built)).not.toContain("import.meta");
  });

  it("the executable ignores .env and bunfig.toml in the current folder", () => {
    const args = compileArgs({ entry: "main.js", outfile: "out", buildId: "abc" });
    expect(args.filter((arg) => arg.startsWith("--asset"))).toEqual(["--asset=public", "--asset=DESIGN.md", "--asset=skill"]);
    expect(args[args.indexOf("--define") + 1]).toEndWith('USE_CODE_CLI_BUILD_ID="abc"');
    expect(args).toContain("--no-compile-autoload-dotenv");
    expect(args).toContain("--no-compile-autoload-bunfig");
  });
});
