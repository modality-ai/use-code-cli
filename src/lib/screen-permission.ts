import { dirname } from "node:path";
import { readPermissions } from "./desktop-spaces";

/** INFO: Every message about the missing permission starts with this text; the capture pages use it as their title. */
export const SCREEN_NOT_ALLOWED = "Screen recording is not allowed yet.";

/** INFO: How to allow it, for the program that runs this server: the Mac app, or a terminal app. */
export function screenNotAllowedMessage(program: string = process.execPath): string {
  const steps = dirname(program).endsWith(".app/Contents/MacOS")
    ? 'Click the use-code-cli icon in the menu bar, choose "Allow Screenshots (Screen Recording)…" and turn on use-code-cli in the list. Then try again. If it still fails, choose Stop Server and then Start Server in the same menu.'
    : "Open System Settings > Privacy & Security > Screen & System Audio Recording and turn on the terminal app that started this server. Then quit that terminal app, open it again and start the server again.";
  return `${SCREEN_NOT_ALLOWED} ${steps}`;
}

/** INFO: The message when macOS says that screen recording is off, else null; "could not tell" is also null. */
export async function missingScreenPermission(read = readPermissions): Promise<string | null> {
  return (await read()).screenRecording === false ? screenNotAllowedMessage() : null;
}
