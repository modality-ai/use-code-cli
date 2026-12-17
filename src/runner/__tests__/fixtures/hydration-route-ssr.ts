// Subprocess fixture for hydration.test.ts: the REAL server's HTML for one
// route (src/runner/server.ts createApp, with its own build-transform registration
// following the built bundle's marker), authenticated as the owner.
//
//   bun hydration-route-ssr.ts <path>
//
// HOME comes from the test preload (temp dir), so the session store is a test one.
import { createApp } from "../../server";
import { issueSession, SESSION_COOKIE } from "../../../lib/web/auth";

const [path] = process.argv.slice(2);
const cookie = `${SESSION_COOKIE}=${await issueSession("owner")}`;
const res = await createApp().fetch(new Request(`http://localhost${path}`, { headers: { Cookie: cookie } }));
if (!res.ok) throw new Error(`GET ${path}: ${res.status}`);
process.stdout.write(await res.text());
