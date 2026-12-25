import { FastHonoMcp } from "modality-mcp-kit";
import { setupMcpCounter } from "@modality-counter/core";
import type { Context, Hono, Next } from "hono";
import { bearerToken, checkMcpPassword, MCP_RESET_HINT } from "../lib/mcp-password";

export async function requireMcpPassword(c: Context, next: Next) {
  if (c.req.method === "OPTIONS") return next(); // let CORS preflight through
  const result = await checkMcpPassword(bearerToken(c.req.header("Authorization")));
  if (result === "ok") return next();
  c.header("WWW-Authenticate", 'Bearer realm="mcp"');
  const error = result === "not-set" ? `MCP password not set; ${MCP_RESET_HINT}` : "invalid MCP password";
  return c.json({ success: false, error }, 401);
}

export const initMcp = (app: Hono) => {
  // Registered before FastHonoMcp's own /mcp handlers so it runs first.
  app.use("/mcp", requireMcpPassword);
  app.use("/mcp/*", requireMcpPassword);

  const mcp = new FastHonoMcp({
    name: "counter",
    version: "1.0.0",
  });

  mcp.initHono(app);
  setupMcpCounter(import.meta.dir + "/../../methods", mcp);
};
