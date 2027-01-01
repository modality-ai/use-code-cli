import React from "react";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import ProjectConfig from "../ProjectConfig.client";
import type { SddDirSource } from "../../../../../../lib/stores/helper/sdd-dir-source";

const BASE = { dir: "-w-foo", cwd: "/w/foo", sessions: 1, active: 0, updatedAt: null, path: "/p" };
const DEFAULTS = {
  ...BASE,
  po: "po-foo",
  rawPo: "",
  agentBin: "/path/claude",
  rawAgentBin: "",
  sddDir: "",
  effectiveSddDir: "/w/foo/.sdd",
  sddDirSource: "default" as SddDirSource,
};
const CUSTOM = {
  ...DEFAULTS,
  po: "po-x",
  rawPo: "po-x",
  agentBin: "/bin/x",
  rawAgentBin: "/bin/x",
  sddDir: "specs",
  effectiveSddDir: "/w/foo/specs",
  sddDirSource: "project" as SddDirSource,
};

let posted: Record<string, unknown>[] = [];
let originalFetch: typeof fetch;

/** INFO: Answers like POST /my/api/project/[name]/config: a blank po or sddDir is dropped and its default applies. */
function installFetch(defaultSddDir = "/w/foo/.sdd", defaultSource: SddDirSource = "default") {
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    const { po, agentBin, sddDir } = JSON.parse(init.body);
    posted.push({ po, agentBin, sddDir });
    const data = {
      ...(po && { po }),
      agentBin,
      ...(sddDir && { sddDir }),
      effective: { po: po || "po-foo", sddDir: sddDir ? `/w/foo/${sddDir}` : defaultSddDir, sddDirSource: sddDir ? "project" : defaultSource },
    };
    return Response.json({ success: true, data });
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  posted = [];
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  cleanIt({ withoutJsdom: true });
  globalThis.fetch = originalFetch;
});

async function mount(data: typeof DEFAULTS) {
  let result!: ReturnType<typeof render>;
  await act(() => {
    result = render(<ProjectConfig name="foo" initial={{ name: "foo", data: { success: true, data } }} />);
  });
  const { container } = result;
  const field = (id: string) => container.querySelector(`#${id}`) as HTMLInputElement;
  return {
    container,
    field,
    hint: () => container.querySelector("#project-sdd-dir-hint")?.textContent ?? "",
    poHint: () => container.querySelector("#project-po-hint")?.textContent ?? "",
    type: async (id: string, value: string) => {
      const input = field(id);
      const win = input.ownerDocument.defaultView as any;
      const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      await act(() => {
        setter?.call(input, value);
        input.dispatchEvent(new win.Event("input", { bubbles: true }));
      });
    },
    save: async () => {
      const button = [...container.querySelectorAll("button")].find((b) => b.textContent === "Save");
      expect(button?.disabled).toBe(false);
      await act(async () => { button?.click(); });
    },
  };
}

describe("ProjectConfig save", () => {
  it("posts the raw SDD dir and shows the new effective path", async () => {
    installFetch();
    const page = await mount(CUSTOM);
    expect(page.hint()).toContain('Current path: "/w/foo/specs".');
    await page.type("project-sdd-dir", "docs/specs");
    await page.save();
    expect(posted).toEqual([{ po: "po-x", agentBin: "/bin/x", sddDir: "docs/specs" }]);
    expect(page.field("project-sdd-dir").value).toBe("docs/specs");
    expect(page.hint()).toContain('Current path: "/w/foo/docs/specs".');
    expect(page.container.textContent).toContain("Saved");
  });

  it("clearing the SDD dir posts an empty string and shows the default path", async () => {
    installFetch();
    const page = await mount(CUSTOM);
    await page.type("project-sdd-dir", "");
    await page.save();
    expect(posted[0]?.sddDir).toBe("");
    expect(page.hint()).toContain('Current path: "/w/foo/.sdd" (default).');
  });

  it("clearing the SDD dir shows the machine-wide default when the server derives one", async () => {
    installFetch("/h/workspace/sdd/foo", "user-config");
    const page = await mount(CUSTOM);
    await page.type("project-sdd-dir", "");
    await page.save();
    expect(page.hint()).toContain('Current path: "/h/workspace/sdd/foo" (from use-code-cli config).');
    expect(page.field("project-sdd-dir").placeholder).toBe("/h/workspace/sdd/foo");
  });

  it("saving the PO does not store the detected agent bin or the default SDD dir", async () => {
    installFetch();
    const page = await mount(DEFAULTS);
    await page.type("project-po", "po-new");
    await page.save();
    expect(posted).toEqual([{ po: "po-new", agentBin: "", sddDir: "" }]);
  });

  it("saving the SDD dir with no stored PO does not store po-foo", async () => {
    installFetch();
    const page = await mount(DEFAULTS);
    await page.type("project-sdd-dir", "specs");
    await page.save();
    expect(posted).toEqual([{ po: "", agentBin: "", sddDir: "specs" }]);
    expect(page.field("project-po").value).toBe("");
    expect(page.poHint()).toContain('Current PO: "po-foo" (default).');
  });

  it("clearing a stored PO posts it empty and shows the default PO", async () => {
    installFetch();
    const page = await mount(CUSTOM);
    expect(page.poHint()).toContain('Current PO: "po-x".');
    await page.type("project-po", "");
    await page.save();
    expect(posted[0]?.po).toBe("");
    expect(page.field("project-po").placeholder).toBe("po-foo");
    expect(page.poHint()).toContain('Current PO: "po-foo" (default).');
  });
});
