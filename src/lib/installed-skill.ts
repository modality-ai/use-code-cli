import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PS_BIN } from "../config/macos-bins";
import { buildId, isCompiled } from "./app-root";
import { skillSourceDir } from "./methods-dir";
import { useCodeCliDir } from "./state-paths";

/** REASON: Embedded files have no mode or time to keep, so a plain read and write is enough. */
function copyFolder(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const [source, target] = [join(from, name), join(to, name)];
    if (statSync(source).isDirectory()) copyFolder(source, target);
    else writeFileSync(target, readFileSync(source));
  }
}

/**
 * INFO: Copies the skill to `target` unless it is already there. `target` is complete whenever it exists,
 * because the files go to a temporary name that is renamed at the end.
 */
export function extractSkill(source: string, target: string): string {
  if (existsSync(target)) return target;
  mkdirSync(dirname(target), { recursive: true });
  const partial = `${target}.partial-${randomUUID()}`;
  try {
    copyFolder(source, partial);
    renameSync(partial, target);
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    // REASON: Another process can finish the same copy first, and then the rename fails.
    if (!existsSync(target)) throw error;
  }
  return target;
}

/**
 * INFO: A skill folder that other programs can read: src/ in a repo or dist/ install.
 * REASON: Other programs cannot see inside the executable, so the compiled app links to a copy on disk. The build id
 * in the path gives each version its own copy.
 */
export function installedSkillDir(): string {
  if (!isCompiled()) return skillSourceDir();
  return extractSkill(skillSourceDir(), join(useCodeCliDir(), "skill", buildId()));
}

/**
 * INFO: True when `ps -axo pid=,ucomm=,args=` output shows another process of the executable, in any version. The short
 * `__app` commands do not count: the Mac app waits in one while this server starts, and they read no skill.
 */
export function showsOtherExecutable(output: string, pid = process.pid): boolean {
  return output.split("\n").some((line) => {
    const [, other, args] = /^\s*(\d+)\s+use-code-cli\s+(.*)$/.exec(line) ?? [];
    return other !== undefined && Number(other) !== pid && !/ __app\b/.test(args!);
  });
}

function otherExecutableRuns(): boolean {
  const { success, stdout } = Bun.spawnSync([PS_BIN, "-axo", "pid=,ucomm=,args="]);
  // REASON: Without an answer, a running version may still need its folder.
  return !success || showsOtherExecutable(stdout.toString());
}

/**
 * INFO: Removes the skill folders of older builds. `inUse` is the folder that the methods link points to. While another
 * copy of the executable runs, every folder stays, because it may be reading its own.
 */
export function removeOldSkills(root: string, inUse: string, othersRun = otherExecutableRuns): void {
  const old = readdirSync(root).map((name) => join(root, name)).filter((folder) => folder !== inUse);
  if (old.length === 0 || othersRun()) return;
  for (const folder of old) rmSync(folder, { recursive: true, force: true });
}
