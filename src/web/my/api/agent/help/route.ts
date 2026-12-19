import { readJsonBody } from "../../../../../lib/web/request";
import { looksLikeAgentBin } from "../../../../../lib/agent-command";
import { agentHelpFailure, runAgentHelp, type RunAgentHelpResult } from "../../../../../lib/session-create-spawn";

/**
 * `claude --help` for the agent bin the create-session page is about to use.
 *
 * Runs the binary inside the same PTY machinery as a session (spawnPty, via
 * runAgentHelp): no project, no session, no registered job. The page dumps the
 * output so a user can see which arguments (e.g. a hero name like `James`) the
 * agent accepts before typing them in the args field.
 */

export interface AgentHelpDeps {
  runHelp?: (bin: string) => Promise<RunAgentHelpResult>;
}

export async function agentHelp(request: Request, deps: AgentHelpDeps = {}): Promise<Response> {
  const body = await readJsonBody(request);
  const bin = String(body?.bin || "").trim();
  if (!bin) return Response.json({ success: false, error: "missing bin" }, { status: 400 });
  if (!looksLikeAgentBin(bin)) {
    return Response.json(
      { success: false, error: "Agent bin must be the binary alone, without arguments." },
      { status: 400 },
    );
  }

  try {
    const run = deps.runHelp ?? ((value: string) => runAgentHelp({ bin: value }));
    const { code, output, timedOut } = await run(bin);
    if (timedOut) {
      return Response.json(
        { success: false, error: `\`${bin} --help\` did not finish in time.`, output },
        { status: 504 },
      );
    }
    const failure = agentHelpFailure(bin, { code, output, timedOut });
    if (failure) return Response.json({ success: false, error: failure, code, output }, { status: 400 });
    return Response.json({ success: true, code, output });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json({ success: false, error: message }, { status: 500 });
  }
}

export async function POST(request: Request): Promise<Response> {
  return agentHelp(request);
}
