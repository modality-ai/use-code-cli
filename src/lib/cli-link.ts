import { accessSync, constants, existsSync, lstatSync, mkdirSync, readlinkSync, renameSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homeDir } from "./state-paths";

/** INFO: "Install Command Line Tool…" of the Mac app: a link named use-code-cli to the executable inside the app. */

const NAME = "use-code-cli";

interface CliLinkPlan {
  kind: "create" | "replace" | "installed" | "blocked";
  /** INFO: Where the link is, or will be. */
  link: string;
  /** INFO: What an existing link points to now. */
  current?: string;
  /** INFO: The text that the app shows before it changes anything. */
  message: string;
}

interface CliLinkOptions {
  /** INFO: The executable inside the app. */
  program: string;
  /** INFO: The PATH of the user's terminal. */
  path: string;
  /** INFO: The folders for a new link, best first. */
  folders?: string[];
}

function canWrite(folder: string): boolean {
  try {
    accessSync(folder, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function planCliLink({ program, path, folders }: CliLinkOptions): CliLinkPlan {
  const onPath = path.split(":").filter(Boolean);
  const ownFolder = join(homeDir(), ".local", "bin");
  const candidates = folders ?? ["/usr/local/bin", ownFolder];
  // REASON: lstat also sees a link whose target is gone; a lookup of the command would miss it.
  const stat = (folder: string) => lstatSync(join(folder, NAME), { throwIfNoEntry: false });
  const taken = [...onPath, ...candidates].find(stat);
  const folder = taken ?? candidates.find((entry) => onPath.includes(entry) && canWrite(entry)) ?? candidates.at(-1)!;
  const link = join(folder, NAME);

  const pathHelp = onPath.includes(folder)
    ? ""
    : `\n\nYour terminal does not look in ${folder} yet. Add this line to ~/.zprofile and open a new terminal window:\nexport PATH="${folder}:$PATH"`;
  const blocked = (message: string, current?: string): CliLinkPlan => ({ kind: "blocked", link, current, message });

  // REASON: macOS runs a downloaded app from a temporary folder until it is moved, and a link to there stops working.
  if (program.includes("/AppTranslocation/")) return blocked("Move the app to the Applications folder first, then open it from there.");
  if (!taken) {
    if (existsSync(folder) && !canWrite(folder)) return blocked(`You cannot write in ${folder}, so the command line tool was not installed.`);
    return { kind: "create", link, message: `This creates the command ${NAME} for your terminal:\n${link}\n\nIt runs the copy inside this app.${pathHelp}` };
  }
  if (!stat(folder)!.isSymbolicLink()) {
    return blocked(`${link} is a file, not a link, so it was left as it is. Move it away first, then try again.`);
  }
  const current = resolve(folder, readlinkSync(link));
  if (current === program) return { kind: "installed", link, current, message: `The command line tool is installed.\n${link}${pathHelp}` };
  if (!canWrite(folder)) {
    return blocked(`${link} already exists and points to:\n${current}\n\nYou cannot write in ${folder}, so it was left as it is.`, current);
  }
  return {
    kind: "replace", link, current,
    message: `${link} already exists and points to:\n${current}\n\nReplace it with a link to this app? The program that it points to now is not deleted.${pathHelp}`,
  };
}

/** INFO: Carries out the plan that the user agreed to. `agreedCurrent` is the old target that the user saw. */
export function installCliLink(options: CliLinkOptions, agreedCurrent?: string): CliLinkPlan {
  const plan = planCliLink(options);
  if (plan.kind === "installed" || plan.kind === "blocked") return plan;
  if (plan.current !== agreedCurrent) throw new Error(`${plan.link} changed in the meantime. Nothing was replaced; try again.`);
  mkdirSync(dirname(plan.link), { recursive: true });
  // REASON: The rename replaces an old link in one step, so the command never disappears.
  const fresh = `${plan.link}.new-${process.pid}`;
  symlinkSync(options.program, fresh);
  renameSync(fresh, plan.link);
  return planCliLink(options);
}
