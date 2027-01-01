import { z } from "zod";
import type { CLICommand } from "modality-cli-kit";
import { spawn } from "node:child_process";
import { httpsEnv } from "../../lib/server/launch";
import { serverPort } from "../../lib/server/server-port";
import { selfCommand } from "../../lib/self-command";

const StartArgsSchema = z.object({
  port: z
    .coerce.number()
    .optional()
    .describe("Port to listen on (default: PORT env, then `use-code-cli config get port`, then 3000)"),
  host: z
    .string()
    .optional()
    .describe("Host to bind (default: 127.0.0.1)"),
  "include-offline": z
    .boolean()
    .optional()
    .describe("Include offline sessions"),
  https: z
    .boolean()
    .optional()
    .describe(
      "Serve HTTPS + HTTP/3 (QUIC) with a self-signed dev cert valid for localhost, 127.0.0.1 and ::1 only " +
        "(a LAN IP or HOST=0.0.0.0 also gets a name mismatch); disables the tunnel (or HTTPS=1 env)",
    ),
});

type StartArgs = z.infer<typeof StartArgsSchema>;

async function startCommandExecute(args: StartArgs) {
  const port = args.port ?? serverPort();
  const host = args.host ?? process.env.HOST ?? "127.0.0.1";
  const [command, ...commandArgs] = selfCommand("server");

  const child = spawn(command!, commandArgs, {
    stdio: "inherit",
    env: { ...process.env, PORT: String(port), HOST: host, ...httpsEnv(args) },
  });

  return new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", () => resolve());
  });
}

export const startCommand: CLICommand = {
  name: "start",
  description: "Start the use-code-cli web server.",
  inputSchema: StartArgsSchema,
  execute: startCommandExecute,
  examples: ["use-code-cli start", "use-code-cli start --port 8080", "use-code-cli start --https"],
};