import { userPort } from "../stores/user-config-store";

export const DEFAULT_PORT = 3000;

/** INFO: The port of a server that is started without --port: the PORT variable, then the configured port, then 3000. */
export function serverPort(): number {
  return Number(process.env.PORT || (userPort() ?? DEFAULT_PORT));
}
