import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { moduleFilesIn } from "../src/lib/server/module-loader";
import { resolveWebModule } from "../src/lib/server/server-tree-page";
import { SERVER_TREE_MANIFEST, type ServerTreeManifest } from "../src/lib/web/server-tree";
import { discoverFiles, PAGE_FILE } from "../src/lib/web/web-routes";

/**
 * INFO: Generates the module list of the compiled executable (src/lib/server/module-loader.ts): every module that
 * the server imports by a computed path. The list comes from dist/, which already has the auto-lazy transform.
 */

const WEB_FILES = [PAGE_FILE, /^layout\.(tsx|ts|jsx|js)$/, /^route\.(tsx|ts|jsx|js)$/];
const TASK_DIRS = ["scripts/scheduler-tasks", "scripts/scheduler-second"];

const withoutExtension = (path: string): string => path.replace(/\.[jt]sx?$/, "");

/** INFO: The modules below `codeDir` (src/ or dist/) that the server finds by scanning, as sorted relative paths. */
export function scanModules(codeDir: string, manifest: ServerTreeManifest): string[] {
  const webDir = join(codeDir, "web");
  const clientModules = [...Object.values(manifest.routes).flat(), ...manifest.clients];
  const files = [
    ...WEB_FILES.flatMap((pattern) => [...discoverFiles(webDir, "", pattern).values()]),
    ...TASK_DIRS.flatMap((dir) => moduleFilesIn(join(codeDir, dir))),
    ...clientModules.map(({ file }) => resolveWebModule(webDir, file)),
  ];
  const paths = files.map((file) => relative(codeDir, file)).filter((path) => !path.split("/").includes("__tests__"));
  return [...new Set(paths)].sort();
}

/** INFO: One line for each module that only one of the two lists has; an empty result means that they agree. */
export function listDifferences(listed: string[], scanned: string[]): string[] {
  const [inList, inScan] = [new Set(listed.map(withoutExtension)), new Set(scanned.map(withoutExtension))];
  return [
    ...[...inScan].filter((path) => !inList.has(path)).map((path) => `${path} is in src/ but not in dist/`),
    ...[...inList].filter((path) => !inScan.has(path)).map((path) => `${path} is in dist/ but not in src/`),
  ];
}

/** INFO: The pages that the client build has not seen. They would be served without hydration. */
function pagesMissingFromManifest(listed: string[], manifest: ServerTreeManifest): string[] {
  const pages = listed.filter((path) => /^web\/(?:.*\/)?page\.js$/.test(path)).map((path) => path.slice("web/".length).replace(/\/?page\.js$/, ""));
  return pages.filter((page) => !manifest.pages || !(page in manifest.pages)).map((page) => `page ${page || "/"} is not in ${SERVER_TREE_MANIFEST}`);
}

/** INFO: The module paths for the list. It throws when dist/, src/ and the client build do not agree. */
export function collectModules(root: string): string[] {
  const manifestPath = join(root, "public", "dist", SERVER_TREE_MANIFEST);
  for (const needed of [join(root, "dist", "runner", "server.js"), manifestPath]) {
    if (!existsSync(needed)) throw new Error(`module list: ${needed} is missing; run bun run build first`);
  }
  const manifest: ServerTreeManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const listed = scanModules(join(root, "dist"), manifest);
  const problems = [
    ...listDifferences(listed, scanModules(join(root, "src"), manifest)),
    ...pagesMissingFromManifest(listed, manifest),
  ];
  if (problems.length > 0) throw new Error(`module list: the build is out of date; run bun run build\n  ${problems.join("\n  ")}`);
  return listed;
}

/** INFO: The source of the list module. `distImport` is the import path of dist/ as seen from that module. */
export function moduleListSource(paths: string[], distImport: string): string {
  const entries = paths.map((path) => `  ${JSON.stringify(path)}: () => import(${JSON.stringify(`${distImport}/${path}`)}),`);
  return `export const modules = {\n${entries.join("\n")}\n};\n`;
}
