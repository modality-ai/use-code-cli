import { createCliRunner, loadProjectEnv } from "modality-cli-kit";
import { aiTool } from "../scripts";
import { cliConfig } from "../config/cliConfig";
import { normalizeCliArgv } from "./cli-argv";
import { setProjectRunStreamMode } from "./project-run-stream-mode";

/**
 * The use-code-cli CLI. All the generic machinery (help, alias resolution, arg
 * validation, dispatch) lives in `modality-cli-kit`; this file only wires the
 * shared config (src/config/cliConfig.ts) to the runner. Passing `aiTool`
 * routes command dispatch through the same counter-script entry point the MCP
 * server uses, and makes an empty invocation defer to it (no-command → help
 * text, built from the same config so it matches `--help`).
 */
export const cli = createCliRunner({ ...cliConfig, aiTool });

/**
 * Run the CLI from raw argv.
 *
 * `talk` supports a `---` separator whose tail must survive the kit's flag
 * parser, so argv is rewritten here — before `cli.run` validates it.
 * `project-run` supports a `---` separator the same way.
 */
export async function runCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  loadProjectEnv();
  const { argv: normalized, error } = await normalizeCliArgv(argv);
  if (error) {
    console.error(error);
    return 1;
  }
  const isStreamCmd = normalized[0] === "project-run-stream";
  const isJson = normalized.some((t) => t === "--json");
  const isJsonl = normalized.some((t) => t === "--jsonl");
  // Its output comes live too: as text, or as one JSON message per line.
  const isFollow = normalized[0] === "session" && normalized.includes("--follow");
  const isLive = isStreamCmd || isFollow;
  if (isLive) {
    const jsonMode = isFollow ? "jsonl" : "none";
    setProjectRunStreamMode(isJson ? jsonMode : isJsonl ? "jsonl" : "raw");
  }
  try {
    return await cli.run(normalized);
  } finally {
    if (isLive) setProjectRunStreamMode("none");
  }
}
