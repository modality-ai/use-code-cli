import { z } from "zod";
import type { CLICommand } from "modality-cli-kit";
import { readUserMcpServers, type UserMcpServer } from "../../lib/claude-config";
import { bearerToken, checkMcpPassword, resetMcpPassword } from "../../lib/mcp-password";
import { whichClaude } from "../../lib/whichBin";

const MCP_SERVER_NAME = "counter";

const McpArgsSchema = z.object({
  "reset-password": z.boolean().optional().default(false).describe("Make a new MCP password (the old one stops working) and print it once"),
  install: z
    .boolean()
    .optional()
    .default(false)
    .describe("Make a new MCP password and add the endpoint to Claude Code's user (global) MCP settings, keeping a working entry as it is; with --reset-password, always a new password"),
  uninstall: z
    .boolean()
    .optional()
    .default(false)
    .describe("Remove this endpoint's entries from Claude Code's user (global) MCP settings; the password is left as it is"),
});

type McpArgs = z.infer<typeof McpArgsSchema>;

async function runCommand(argv: string[]) {
  const proc = Bun.spawn(argv, { stdout: "ignore", stderr: "pipe", env: process.env });
  const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  return { exitCode, stderr: stderr.trim() };
}

function endpointUrl(): string {
  return `http://localhost:${process.env.PORT || 3000}/mcp`;
}

/** User-scope entries for this endpoint: named `counter`, or any name pointing at `url`. */
function ourEntries(url: string): [string, UserMcpServer][] {
  return Object.entries(readUserMcpServers()).filter(([name, server]) => name === MCP_SERVER_NAME || server.url === url);
}

/** True when the only entry is `counter` at `url` and its password still works. */
async function alreadyInstalled(url: string): Promise<boolean> {
  const entries = ourEntries(url);
  if (entries.length !== 1) return false;
  const [name, server] = entries[0]!;
  if (name !== MCP_SERVER_NAME || server.url !== url) return false;
  return (await checkMcpPassword(bearerToken(server.headers?.Authorization))) === "ok";
}

async function removeEntries(claude: string, names: string[]) {
  for (const name of names) {
    const result = await runCommand([claude, "mcp", "remove", "--scope", "user", name]);
    if (result.exitCode !== 0) return `claude mcp remove ${name} failed (${result.stderr || `exit ${result.exitCode}`})`;
  }
  return null;
}

/**
 * Leaves exactly one user-scope entry for this endpoint. Every earlier one
 * (`claude mcp add` refuses an existing name) is removed first.
 */
async function installInClaude(claude: string, url: string, password: string) {
  const removeError = await removeEntries(claude, ourEntries(url).map(([name]) => name));
  if (removeError) return { exitCode: 1, stderr: removeError };
  return runCommand([
    claude, "mcp", "add", "--scope", "user", "--transport", "http",
    MCP_SERVER_NAME, url, "--header", `Authorization: Bearer ${password}`,
  ]);
}

async function uninstallFromClaude(url: string) {
  const claude = whichClaude();
  if (!claude) return { success: false, message: "claude not found on PATH; nothing was removed." };
  const names = ourEntries(url).map(([name]) => name);
  if (names.length === 0) return { success: true, message: `No user MCP entry for ${url}; nothing to remove.` };
  const removeError = await removeEntries(claude, names);
  if (removeError) return { success: false, message: `${removeError}.` };
  return { success: true, message: `Removed ${names.map((n) => `'${n}'`).join(", ")} from Claude Code's user MCP settings.` };
}

async function mcp(args: McpArgs) {
  const chosen = [args["reset-password"], args.install, args.uninstall].filter(Boolean).length;
  if (chosen === 0) {
    return { success: false, message: "Nothing to do. Use --reset-password, --install (add to Claude Code) or --uninstall (remove from Claude Code)." };
  }
  const url = endpointUrl();
  if (args.uninstall) {
    if (chosen > 1) return { success: false, message: "--uninstall cannot be combined with --install or --reset-password." };
    return uninstallFromClaude(url);
  }
  // Look up claude before resetting, so a missing binary leaves the old password working.
  const claude = args.install ? whichClaude() : null;
  if (args.install && !claude) {
    return { success: false, message: "claude not found on PATH; install Claude Code or use --reset-password and add the server yourself." };
  }
  // Idempotent: a working entry is kept as it is. --reset-password forces a new one.
  if (claude && !args["reset-password"] && (await alreadyInstalled(url))) {
    return { success: true, message: `'${MCP_SERVER_NAME}' (${url}) is already in Claude Code's user MCP settings; nothing changed.` };
  }

  const password = await resetMcpPassword();
  // There is no command to print the password again: show it now.
  console.log(`MCP password (shown once; reset again if lost): ${password}`);
  const addLine = `claude mcp add --scope user --transport http ${MCP_SERVER_NAME} ${url} --header "Authorization: Bearer ${password}"`;

  if (!claude) {
    console.log(addLine);
    return { success: true, message: undefined };
  }
  const result = await installInClaude(claude, url, password);
  if (result.exitCode !== 0) {
    console.log(addLine);
    return { success: false, message: `claude mcp add failed (${result.stderr || `exit ${result.exitCode}`}); run the line above yourself.` };
  }
  return { success: true, message: `Added '${MCP_SERVER_NAME}' (${url}) to Claude Code's user MCP settings. Restart open Claude sessions to load it.` };
}

export const mcpCommand: CLICommand = {
  name: "mcp",
  description: "Manage the /mcp endpoint password (derived from ~/.use-code-cli/webauthn-secret) and add or remove the endpoint in Claude Code",
  inputSchema: McpArgsSchema,
  execute: (args) => mcp(args as McpArgs),
  examples: ["use-code-cli mcp --reset-password", "use-code-cli mcp --install", "use-code-cli mcp --uninstall"],
};
