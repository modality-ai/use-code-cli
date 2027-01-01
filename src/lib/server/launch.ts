/** `start` CLI flags as the env vars the server reads; flags override env. */
export function httpsEnv(args: { https?: boolean }): Record<string, string> {
  return args.https === undefined ? {} : { HTTPS: args.https ? "1" : "0" };
}
