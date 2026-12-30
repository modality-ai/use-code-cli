import { listJobs } from "./pty";

type SubmitResult = { success?: boolean; data?: { submitted?: false } };

interface TerminalDeps {
  listJobs?: typeof listJobs;
  /** Submits text through `pty-input --enter`; tests pass a stub. */
  submit?: (jobId: string, text: string) => Promise<SubmitResult>;
}

async function submitViaPtyInput(jobId: string, text: string): Promise<SubmitResult> {
  // At call time: the commands import the library, not the other way round.
  const { ptyInputCommand } = await import("../scripts/commands/pty-input");
  return (await ptyInputCommand.execute({ jobId, data: text, enter: true })) as SubmitResult;
}

/**
 * Type the message into the session's use-code-cli terminal, the way the user
 * would (`pty-input --enter`).
 *
 * This is why the web chat prefers the terminal. A message on the messaging
 * socket reaches Claude Code as a peer's message, not the user's, so after an
 * interrupt every such message keeps the "the user has not written since"
 * reminder alive and the model declines to act on it. Typed input is the user.
 * Only the web chat may do this, at once or from the hold queue: it is the user
 * typing. Agent-to-agent talk stays on the socket, or a peer would speak with
 * the user's voice.
 *
 * Returns "no-terminal" when the session has no live terminal, so the caller
 * can fall back to the socket; "failed" when the paste itself was refused
 * (nothing was typed, so falling back is safe); "unsubmitted" when the text is
 * in the input box but Enter was not accepted (falling back would send it twice).
 */
export async function typeIntoTerminal(
  pid: number,
  text: string,
  deps: TerminalDeps = {},
): Promise<"sent" | "no-terminal" | "failed" | "unsubmitted"> {
  const jobs = await (deps.listJobs ?? listJobs)();
  const job = jobs.find((j) => j.live && j.pid === pid && j.controlPath);
  if (!job) return "no-terminal";

  const result = await (deps.submit ?? submitViaPtyInput)(job.jobId, text);
  if (result?.success === true) return "sent";
  return result?.data?.submitted === false ? "unsubmitted" : "failed";
}
