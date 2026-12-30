import { beforeEach } from "bun:test";
import { createEnv } from "./scoped-env";

const REPO_TUNNEL_KEYS = ["TUNNEL_HOST_NAME", "TUNNEL_TRANSPORT_PROTOCOL"];

/**
 * Bun loads the repo .env into every test run, and its TUNNEL_HOST_NAME would
 * switch tunnel tests into named-tunnel mode. Cleared now and before each test;
 * a test that needs one sets it inside the test. Not restored: no test should
 * see the machine's real tunnel settings.
 */
export function clearRepoTunnelEnv(): void {
  const env = createEnv();
  const clear = () => {
    for (const key of REPO_TUNNEL_KEYS) env.unset(key);
  };
  clear();
  beforeEach(clear);
}
