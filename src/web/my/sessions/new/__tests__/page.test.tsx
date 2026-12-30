import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeProjectDir } from "../../../../../lib/sessions";
import CreateSessionRoute, { loadData } from "../page";
import { named } from "../../../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

const originalHome = process.env.HOME;
const originalGlobalAgentBin = process.env.GLOBAL_AGENT_BIN;
const testHome = join(tmpdir(), `use-code-cli-sessions-new-${process.pid}`);
const project = "/repo/use-code-cli";
const dirName = encodeProjectDir(project);

function setupHome(projectsJson?: unknown) {
  mkdirSync(join(testHome, ".use-code-cli"), { recursive: true });
  if (projectsJson !== undefined) {
    writeFileSync(join(testHome, ".use-code-cli", "projects.json"), JSON.stringify(projectsJson));
  }
  testEnv.set("HOME", testHome);
}

afterEach(() => {
  rmSync(testHome, { recursive: true, force: true });
  if (originalHome === undefined) testEnv.unset("HOME");
  else testEnv.set("HOME", originalHome);
  if (originalGlobalAgentBin === undefined) testEnv.unset("GLOBAL_AGENT_BIN");
  else testEnv.set("GLOBAL_AGENT_BIN", originalGlobalAgentBin);
});

const req = (url: string) => new Request(`http://localhost${url}`);

describe("/my/sessions/new loadData", () => {
  it("returns nothing without ?project, so the page redirects to the picker", async () => {
    setupHome({});
    const data = await loadData({ request: req("/my/sessions/new") });
    expect(data).toEqual({});
    const html = renderToStaticMarkup(React.createElement(CreateSessionRoute, data));
    expect(html).toContain("Choose a project first");
    expect(html).not.toContain('id="agent-bin"');
  });

  it("canonicalizes the project through the resolver", async () => {
    setupHome({});
    const seen: string[] = [];
    const data = await loadData({
      request: req("/my/sessions/new?project=-repo-use-code-cli"),
      resolveProject: async (value) => {
        seen.push(value);
        return project;
      },
    });
    expect(seen).toEqual(["-repo-use-code-cli"]);
    expect(data.project).toBe(project);
  });

  it("prefills the agent bin of the project, else GLOBAL_AGENT_BIN, else PATH, and names the source", async () => {
    await named("prefills the project-config agent bin and names the source", async () => {
      setupHome({ [dirName]: { agentBin: "/from/config/claude" } });
      testEnv.set("GLOBAL_AGENT_BIN", "/from/global/claude");
      const data = await loadData({ request: req(`/my/sessions/new?project=${encodeURIComponent(project)}`), resolveProject: async () => project });
      expect(data.agentBin).toBe("/from/config/claude");
      expect(data.agentBinSource).toBe("project");
      expect(data.namePlaceholder).toMatch(/^use-code-cli-\d{4}-\d{4}$/);
    });
    await named("reports the GLOBAL_AGENT_BIN source when the project has none", async () => {
      setupHome({});
      testEnv.set("GLOBAL_AGENT_BIN", "/from/global/claude");
      const data = await loadData({ request: req(`/my/sessions/new?project=${encodeURIComponent(project)}`), resolveProject: async () => project });
      expect(data.agentBin).toBe("/from/global/claude");
      expect(data.agentBinSource).toBe("env");
    });
    await named("reports PATH, and none when no agent exists", async () => {
      setupHome({});
      testEnv.unset("GLOBAL_AGENT_BIN");
      // Bun.which finds the claude on the test machine's PATH (or not).
      const data = await loadData({ request: req(`/my/sessions/new?project=${encodeURIComponent(project)}`), resolveProject: async () => project });
      if (data.agentBin) expect(data.agentBinSource).toBe("path");
      else expect(data.agentBinSource).toBe("none");
    });
  });

  it("the PO name is the project's own, else derived from the project", async () => {
    await named("passes the project's configured PO name to the page", async () => {
      setupHome({ [dirName]: { po: "po-custom-name" } });
      const data = await loadData({ request: req(`/my/sessions/new?project=${encodeURIComponent(project)}`), resolveProject: async () => project });
      expect(data.poName).toBe("po-custom-name");
    });
    await named("falls back to the default PO name derived from the project", async () => {
      setupHome({});
      const data = await loadData({ request: req(`/my/sessions/new?project=${encodeURIComponent(project)}`), resolveProject: async () => project });
      expect(data.poName).toBe("po-use-code-cli");
    });
  });
});
