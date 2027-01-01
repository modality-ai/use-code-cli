import { existsSync, lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { CLICommand } from "modality-cli-kit";
import { isCompiled } from "../../lib/app-root";
import { installedSkillDir, removeOldSkills } from "../../lib/installed-skill";
import { methodsDir, skillSourceDir } from "../../lib/methods-dir";

const MethodsArgsSchema = z.object({
  init: z
    .boolean()
    .optional()
    .default(false)
    .describe("Create ~/.use-code-cli/methods with a link to this package's skill; safe to run again"),
});

type MethodsArgs = z.infer<typeof MethodsArgsSchema>;

function initMethods() {
  if (!existsSync(join(skillSourceDir(), "SKILL.mdx"))) {
    return { success: false, message: `No SKILL.mdx in ${skillSourceDir()}; nothing was created.` };
  }
  const source = installedSkillDir();

  const dir = methodsDir();
  // INFO: The methods folder layout is <method>/skills/<skill>.
  const link = join(dir, "use-code-cli", "skills", "use-code-cli");
  const data = { methodsDir: dir, link, source };

  // REASON: lstat sees a dangling link, which existsSync reports as missing.
  const existing = lstatSync(link, { throwIfNoEntry: false });
  if (existing && !existing.isSymbolicLink()) {
    return { success: false, message: `${link} exists and is not a link; move it away and run again.` };
  }
  if (existing && readlinkSync(link) === source) {
    if (isCompiled()) removeOldSkills(dirname(source), source);
    return { success: true, message: `${dir} is already set up; nothing changed.`, data };
  }

  if (existing) unlinkSync(link);
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(source, link, "dir");
  if (isCompiled()) removeOldSkills(dirname(source), source);
  return { success: true, message: `${existing ? "Updated" : "Created"} ${link} -> ${source}`, data };
}

async function methods(args: MethodsArgs) {
  if (!args.init) return { success: false, message: "Nothing to do. Use --init to create ~/.use-code-cli/methods." };
  return initMethods();
}

export const methodsCommand: CLICommand = {
  name: "methods",
  description: "Set up the methods folder (~/.use-code-cli/methods) that exposes this CLI as a skill",
  inputSchema: MethodsArgsSchema,
  execute: (args) => methods(args as MethodsArgs),
  examples: ["use-code-cli methods --init"],
};
