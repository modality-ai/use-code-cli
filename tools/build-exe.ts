import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { collectModules, moduleListSource } from "./module-list";

/**
 * INFO: `bun run build:exe` compiles dist/ and public/ into one executable, release/use-code-cli: the CLI, the web
 * server and the detached hosts (src/runner/exe.ts). `--aot` compiles to machine code, which Bun calls experimental.
 * REASON: It stops when the build is older than src/ and never builds by itself, because `bun run build` replaces
 * the dist/ that the installed CLI runs from.
 */

const RELEASE_DIR = "release";
const EXECUTABLE = "use-code-cli";

/**
 * INFO: The files to embed besides the code: path in the package -> path in the executable.
 * The skill has its own folder there (skillSourceDir in src/lib/methods-dir.ts).
 */
const ASSETS = {
  public: "public",
  "DESIGN.md": "DESIGN.md",
  "src/SKILL.mdx": "skill/SKILL.mdx",
  "src/references": "skill/references",
};

/** INFO: One output of each build step, so that a step that did not run is noticed. */
const BUILD_OUTPUTS = ["public/dist/client-manifest.json", "dist/runner/server.js", "dist/runner/cli.js"];

function filesBelow(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  return (readdirSync(path, { recursive: true }) as string[])
    .map((name) => join(path, name))
    .filter((file) => statSync(file).isFile())
    .sort();
}

/** INFO: A source file that changed after the last build, or undefined. Tests and skill texts are not compiled. */
export function newerThanBuild(root: string): string | undefined {
  const builtAt = Math.min(...BUILD_OUTPUTS.map((file) => statSync(join(root, file)).mtimeMs));
  const isCompiledSource = (file: string) => /\.(tsx?|css)$/.test(file) && !file.includes("/__tests__/");
  const changed = filesBelow(join(root, "src")).find((file) => isCompiledSource(file) && statSync(file).mtimeMs > builtAt);
  return changed && relative(root, changed);
}

/** INFO: The same contents always give the same id, and any changed file gives another one. */
export function buildIdOf(root: string): string {
  const hash = createHash("sha256").update(Bun.version);
  for (const file of ["dist", ...Object.keys(ASSETS)].flatMap((path) => filesBelow(join(root, path)))) {
    hash.update(`\0${relative(root, file)}\0`).update(readFileSync(file));
  }
  return hash.digest("hex").slice(0, 12);
}

/**
 * INFO: Makes require() visible to the compiler.
 * REASON: build:server starts each file that uses require with `var {require}=import.meta;`. The compiler then sees a
 * local variable and leaves the required package out, and the executable fails only when that line runs.
 */
export function withVisibleRequire(code: string): string {
  return code.replace(/^var\s*\{\s*require\s*\}\s*=\s*import\.meta;/, "");
}

/** INFO: Copies the .js files of dist/ that the executable can use. The bundled CLI and the type files are not needed. */
function stageDist(dist: string, target: string): void {
  for (const file of filesBelow(dist).filter((path) => path.endsWith(".js") && path !== join(dist, "runner", "cli.js"))) {
    const copy = join(target, relative(dist, file));
    mkdirSync(dirname(copy), { recursive: true });
    writeFileSync(copy, withVisibleRequire(readFileSync(file, "utf8")));
  }
}

/** REASON: server.ts reads its routes while it is being evaluated, so setModuleList must run before it is imported. */
export function entrySource(distImport: string): string {
  return `import { setModuleList } from "${distImport}/lib/server/module-loader.js";
import { modules } from "./modules.js";

setModuleList(modules);
const { runExe } = await import("${distImport}/runner/exe.js");
await runExe();
`;
}

interface CompileOptions {
  entry: string;
  outfile: string;
  buildId: string;
  aot?: boolean;
}

/**
 * INFO: The bun arguments, for a run in the staging folder.
 * REASON: --bytecode embeds an asset under its own name and --aot under its path from the working folder. The two are
 * the same only for an asset at the top of that folder, so the assets are staged there.
 */
export function compileArgs({ entry, outfile, buildId, aot = false }: CompileOptions): string[] {
  return [
    "build",
    entry,
    "--compile",
    aot ? "--aot" : "--bytecode",
    "--format=esm",
    "--target=bun",
    ...[...new Set(Object.values(ASSETS).map((path) => path.split("/")[0]))].map((asset) => `--asset=${asset}`),
    "--define",
    `process.env.USE_CODE_CLI_BUILD_ID=${JSON.stringify(buildId)}`,
    // REASON: A .env or bunfig.toml in the folder where the user starts the app must not change it.
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    "--outfile",
    outfile,
  ];
}

export async function buildExe(root: string, aot = false): Promise<{ path: string; modules: number; buildId: string }> {
  const modules = collectModules(root);
  const changed = newerThanBuild(root);
  if (changed) throw new Error(`${changed} changed after the last build; run bun run build first`);
  const buildId = buildIdOf(root);
  const release = join(root, RELEASE_DIR);
  mkdirSync(release, { recursive: true });
  const stage = mkdtempSync(join(release, ".build-exe-"));
  try {
    const distImport = "./dist";
    stageDist(join(root, "dist"), join(stage, "dist"));
    writeFileSync(join(stage, "modules.js"), moduleListSource(modules, distImport));
    const entry = join(stage, "main.js");
    writeFileSync(entry, entrySource(distImport));
    const staged = join(stage, EXECUTABLE);
    for (const [from, to] of Object.entries(ASSETS)) cpSync(join(root, from), join(stage, to), { recursive: true });
    const args = compileArgs({ entry, outfile: staged, buildId, aot });
    const proc = Bun.spawn([process.execPath, ...args], { cwd: stage, stdio: ["ignore", "inherit", "inherit"] });
    const code = await proc.exited;
    if (code !== 0) throw new Error(`bun build --compile failed (exit ${code})`);
    // REASON: A rename leaves a running copy of the old executable intact; writing over it would break that copy.
    const path = join(release, aot ? `${EXECUTABLE}-aot` : EXECUTABLE);
    renameSync(staged, path);
    return { path, modules: modules.length, buildId };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const { path, modules, buildId } = await buildExe(process.cwd(), process.argv.includes("--aot"));
    console.log(`build:exe: ${path} (build ${buildId}, ${modules} listed modules, ${Math.round(Bun.file(path).size / 1e6)} MB)`);
  } catch (error) {
    console.error(`build:exe: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
