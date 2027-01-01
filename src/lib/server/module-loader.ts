import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { codeRoot } from "../app-root";
import { discoverFiles, routeSegment } from "../web/web-routes";

/**
 * INFO: The one place that finds and imports modules by path: pages, layouts, API routes, scheduler tasks and the
 * client files of server-tree pages. A repo or dist/ install scans folders. The compiled executable has no folders
 * to scan and cannot import a computed path, so it uses the list that tools/module-list.ts generates.
 */

/** INFO: Path below codeRoot(), such as "web/help/page.js" -> a loader for that module. */
export type ModuleList = Record<string, () => Promise<unknown>>;

let modules: Map<string, () => Promise<unknown>> | undefined;

/**
 * INFO: Switches this process to the generated list; undefined switches back to folder scans.
 * REASON: server.ts reads its routes while it is being evaluated, so the executable calls this before importing it.
 */
export function setModuleList(list: ModuleList | undefined): void {
  modules = list && new Map(Object.entries(list).map(([path, load]) => [join(codeRoot(), path), load]));
}

export function hasModuleList(): boolean {
  return modules !== undefined;
}

export async function loadModule(path: string): Promise<any> {
  if (!modules) return import(path);
  const load = modules.get(path);
  if (!load) throw new Error(`${path} is not in the module list of this executable`);
  return load();
}

export function moduleExists(path: string): boolean {
  return modules ? modules.has(path) : existsSync(path);
}

/** INFO: The paths of the listed modules below `dir`, relative to it. */
function listedBelow(dir: string): string[] {
  return [...modules!.keys()].map((path) => relative(dir, path)).filter((path) => !path.startsWith(".."));
}

/** REASON: The router takes the first match, so /my/schedule/add must come before /my/schedule/:id. */
function staticSegmentsFirst([a]: [string, string], [b]: [string, string]): number {
  const [left, right] = [a.split("/"), b.split("/")];
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const order = Number(left[i]!.startsWith(":")) - Number(right[i]!.startsWith(":"));
    if (order !== 0) return order;
    if (left[i] !== right[i]) return left[i]! < right[i]! ? -1 : 1;
  }
  return left.length - right.length;
}

function listedRoutes(webDir: string, pattern: RegExp): [string, string][] {
  return listedBelow(webDir).flatMap((file): [string, string][] => {
    const segments = file.split("/");
    if (!pattern.test(segments.pop()!)) return [];
    return [[`/${segments.map(routeSegment).join("/")}`, join(webDir, file)]];
  });
}

/** INFO: Route -> file for the web files whose name matches `pattern`, static routes before parameter routes. */
export function discoverRoutes(webDir: string, pattern: RegExp): Map<string, string> {
  const routes = modules ? listedRoutes(webDir, pattern) : [...discoverFiles(webDir, "", pattern)];
  return new Map(routes.sort(staticSegmentsFirst));
}

/** INFO: The .ts and .js files directly in `dir`. It throws when a scanned folder does not exist. */
export function moduleFilesIn(dir: string): string[] {
  const names = modules ? listedBelow(dir).filter((file) => !file.includes("/")) : readdirSync(dir);
  return names.filter((name) => name.endsWith(".ts") || name.endsWith(".js")).map((name) => join(dir, name));
}
