import { beforeEach } from "bun:test";
import { createEnv } from "./scoped-env";

const REPO_TUNNEL_KEYS = ["TUNNEL_TRANSPORT_PROTOCOL"];

/**
 * INFO: Clears the repo's tunnel settings now and before each test; a test that needs one sets it itself.
 * REASON: Bun loads the repo .env into every test run, and its TUNNEL_TRANSPORT_PROTOCOL would change how the tests
 * start cloudflared. It is not restored, because no test should see the real settings.
 */
export function clearRepoTunnelEnv(): void {
  const env = createEnv();
  const clear = () => {
    for (const key of REPO_TUNNEL_KEYS) env.unset(key);
  };
  clear();
  beforeEach(clear);
}
