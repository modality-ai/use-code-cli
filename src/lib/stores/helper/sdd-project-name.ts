import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { homeDir } from "../../state-paths";

const PROJECT_MARKERS = ["package.json", ".git"];

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** REASON: The home folder is never a project root, so a stray ~/package.json or dotfiles repo does not claim every folder below it. */
function findProjectRoot(cwd: string): string | undefined {
  const home = realPath(homeDir());
  for (let folder = cwd; folder !== dirname(folder); folder = dirname(folder)) {
    if (realPath(folder) === home) return undefined;
    if (PROJECT_MARKERS.some((marker) => existsSync(join(folder, marker)))) return folder;
  }
  return undefined;
}

/**
 * INFO: The project's folder name under the machine-wide SDD folder `parent`: that of the nearest folder, from cwd up,
 * holding a package.json or .git, else cwd's own. cwd is the encoded dir name, not a path, when no transcript names it.
 */
export function sddProjectName(dirName: string, cwd: string, parent: string): string {
  const ownName = basename(cwd) || dirName;
  // REASON: A folder inside the SDD folder would otherwise be named after the SDD repo itself.
  const isInsideParent = realPath(cwd).startsWith(realPath(parent) + sep);
  if (!isAbsolute(cwd) || isInsideParent) return ownName;
  const root = findProjectRoot(cwd);
  return root ? basename(root) : ownName;
}
