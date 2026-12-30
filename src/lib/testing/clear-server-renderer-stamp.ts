import { afterEach } from "bun:test";
import { clearRendererStamp } from "reshow-unit";
import { ShellPathContext } from "../web/shell-path";

// Other files server-render AppShell in the same Bun process, which leaves
// react-dom/server's renderer mark on ShellPathContext (see clearRendererStamp).
afterEach(() => clearRendererStamp(ShellPathContext));
