import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as scripts from "../../../../../../scripts/index";
import ProjectConfigPage, { loadData } from "../page";
import type { SddDirSource } from "../../../../../../lib/stores/helper/sdd-dir-source";
import { named } from "../../../../../../lib/__tests__/named-cases";

let restoreSpy: (() => void) | undefined;

afterEach(() => {
  restoreSpy?.();
  restoreSpy = undefined;
});

function mockExecute(result: unknown) {
  const spy = spyOn(scripts.aiTool, "execute").mockResolvedValue(result as never);
  restoreSpy = () => spy.mockRestore();
  return spy;
}

const sampleConfig = { dir: "d", cwd: "/c", sessions: 2, active: 1, updatedAt: null, path: "/p", po: "po-c", rawPo: "", agentBin: "/path/claude", rawAgentBin: "", sddDir: "", effectiveSddDir: "/c/.sdd", sddDirSource: "default" as SddDirSource };
const customConfig = { ...sampleConfig, po: "po-x", rawPo: "po-x", agentBin: "/bin/x", rawAgentBin: "/bin/x", sddDir: "docs/specs", effectiveSddDir: "/c/docs/specs", sddDirSource: "project" as SddDirSource };
const successResult = { success: true, data: sampleConfig };
const notFoundResult = { success: false, message: "No project matches" };

describe("ProjectConfigPage loadData", () => {
  it("reads the project named by the props or the route, else none", async () => {
    await named("calls aiTool.execute with project command and name", async () => {
      const spy = mockExecute(successResult);
      const res = await loadData({ name: "foo" });
      expect(spy).toHaveBeenCalledWith({ command: "project", target: "foo" });
      expect(res.initial?.data).toEqual(successResult);
    });
    restoreSpy?.();
    await named("falls back to params.name", async () => {
      mockExecute(successResult);
      const res = await loadData({ params: { name: "bar" } });
      expect(res.name).toBe("bar");
    });
    restoreSpy?.();
    await named("defaults to empty string when no name given", async () => {
      mockExecute(notFoundResult);
      const res = await loadData();
      expect(res.name).toBe("");
    });
  });
});

function renderPage(data: typeof sampleConfig): string {
  return renderToStaticMarkup(React.createElement(ProjectConfigPage, { name: "foo", initial: { name: "foo", data: { success: true, data } } }));
}

function inputTag(html: string, id: string): string {
  return html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`))?.[0] ?? "";
}

describe("ProjectConfigPage rendering", () => {
  it("inputs hold the stored values, with defaults shown only as hints", async () => {
    await named("nothing stored: empty inputs, default path in the hint", async () => {
      const html = renderPage(sampleConfig);
      const po = inputTag(html, "project-po");
      expect(po).toContain('value=""');
      expect(po).toContain('placeholder="po-c"');
      expect(html).toContain('Current PO: &quot;po-c&quot; (default). Leave');
      const agentBin = inputTag(html, "agent-bin");
      expect(agentBin).toContain('value=""');
      expect(agentBin).toContain('placeholder="/path/claude"');
      const sddDir = inputTag(html, "project-sdd-dir");
      expect(sddDir).toContain('aria-label="SDD dir"');
      expect(sddDir).toContain('value=""');
      expect(sddDir).toContain('placeholder="/c/.sdd"');
      expect(html).toContain('Current path: &quot;/c/.sdd&quot; (default). Leave');
    });
    await named("nothing stored, machine-wide sddDir: its subfolder is the default", async () => {
      const html = renderPage({ ...sampleConfig, effectiveSddDir: "/h/workspace/sdd/c", sddDirSource: "user-config" });
      expect(inputTag(html, "project-sdd-dir")).toContain('value=""');
      expect(inputTag(html, "project-sdd-dir")).toContain('placeholder="/h/workspace/sdd/c"');
      expect(html).toContain('Current path: &quot;/h/workspace/sdd/c&quot; (from use-code-cli config). Leave');
    });
    await named("stored values: raw in the inputs, absolute path in the hint", async () => {
      const html = renderPage(customConfig);
      expect(inputTag(html, "project-po")).toContain('value="po-x"');
      expect(inputTag(html, "project-po")).toContain('placeholder=""');
      expect(html).toContain('Current PO: &quot;po-x&quot;. Leave');
      expect(inputTag(html, "agent-bin")).toContain('value="/bin/x"');
      expect(inputTag(html, "project-sdd-dir")).toContain('value="docs/specs"');
      expect(html).toContain('Current path: &quot;/c/docs/specs&quot;. Leave');
    });
  });

  it("shows the project's details, or why there are none", async () => {
    await named("renders project details on success", async () => {
      const html = renderToStaticMarkup(React.createElement(ProjectConfigPage, { name: "foo", initial: { name: "foo", data: successResult } }));
      expect(html).toContain("Project config: foo");
      expect(html).toContain("cwd");
      expect(html).toContain("/c");
      expect(html).toContain("dirName");
      expect(html).toContain("d");
      expect(html).toContain("2 sessions (1 active)");
      expect(html).toContain("active");
      expect(html).toContain("updated");
      expect(html).toContain("—");
      expect(html).toContain('id="project-po"');
      expect(html).toContain('aria-label="Project PO"');
      expect(html).toContain("Save");
      expect(html).toContain("path");
      expect(html).toContain("/p");
      expect(html).toContain("/my/project/foo");
    });
    await named("renders not-found message and link on failure", async () => {
      const html = renderToStaticMarkup(React.createElement(ProjectConfigPage, { name: "foo", initial: { name: "foo", data: notFoundResult } }));
      expect(html).toContain("No project matches");
      expect(html).toContain("/my/project/foo");
    });
  });
});
