import { FastHonoMcp } from "modality-mcp-kit";
import { setupMcpCounter } from "@modality-counter/core";
import type { Hono } from "hono";

export const initMcp = (app: Hono) => {
  const mcp = new FastHonoMcp({
    name: "counter",
    version: "1.0.0",
  });

  mcp.initHono(app);
  setupMcpCounter(import.meta.dir + "/../../methods", mcp);
};
