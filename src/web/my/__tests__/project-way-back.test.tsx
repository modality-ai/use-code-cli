import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import React from "react";
import { installFakeSessionStorage, pinUrl } from "../../../lib/testing/fake-session-storage";
import * as wayBack from "../../../lib/web/return-point";
import ProjectsApp from "../projects/ProjectsApp.client";
import ProjectExec from "../project/[name]/ProjectExec.client";
import ProjectConfig from "../project/[name]/config/ProjectConfig.client";
import { named } from "../../../lib/__tests__/named-cases";

/** Phase 20 B4c: the project pages' trails, way back and human labels. */
const LONG = "-Volumes-GoldenSnake-git-use-code-cli";
const CONFIG_INITIAL = { success: true, data: { cwd: "/w/foo", dir: "-w-foo" } } as any;

let fake: ReturnType<typeof installFakeSessionStorage>;
let unpin: () => void = () => {};
let originalFetch: typeof fetch;
beforeEach(() => {
  render(<div />);
  cleanIt({ withoutJsdom: true });
  fake = installFakeSessionStorage();
  wayBack.resetReturnPointForTests();
  originalFetch = globalThis.fetch;
  globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
});
afterEach(() => {
  cleanIt({ withoutJsdom: true });
  unpin();
  fake.restore();
  wayBack.resetReturnPointForTests();
  globalThis.fetch = originalFetch;
});

const crumbs = (c: Element) =>
  [...c.querySelectorAll('nav[aria-label="Breadcrumb"] ol > li')].map((li) => {
    const a = li.querySelector("a");
    const cur = li.querySelector('[aria-current="page"]');
    return a ? `${a.getAttribute("href")}` : `[${cur?.tagName}:${cur?.getAttribute("title") ?? cur?.textContent}]`;
  });

/** Between two cases of one test. */
const fresh = () => {
  cleanIt({ withoutJsdom: true });
  unpin();
  wayBack.resetReturnPointForTests();
};
/** Mount at `path`, leave to elsewhere, and return the label recorded for it. */
async function labelOnLeave(path: string, el: React.ReactElement) {
  unpin = pinUrl("http://localhost" + path);
  const utils = render(el);
  await act(() => {}, 10);
  wayBack.recordNavigation(wayBack.herePath("/x"), "/my/elsewhere");
  return { utils, label: wayBack.originOf("/my/elsewhere")?.label };
}

describe("project pages: trails and labels (Phase 20 B4c)", () => {
  it("each page's trail, and the label it leaves for the way back", async () => {
    await named("/my/projects: Home / Projects (h1), label 'Projects'", async () => {
      const { utils, label } = await labelOnLeave("/my/projects", <ProjectsApp initial={[]} />);
      expect(crumbs(utils.container)).toEqual(["/", "[H1:Projects]"]);
      expect(label).toBe("Projects");
    });
    fresh();
    await named("session-create picker: Sessions / Choose a project, help kept below, label 'Choose a project'", async () => {
      const { utils, label } = await labelOnLeave(
        "/my/projects?from=session-create",
        <ProjectsApp initial={[]} mode="session-create" />,
      );
      expect(crumbs(utils.container)).toEqual(["/my/sessions", "[H1:Choose a project]"]);
      const nav = utils.container.querySelector("nav")!;
      expect(nav.nextElementSibling?.textContent).toBe("Pick a project, then start a session in it.");
      expect(label).toBe("Choose a project");
    });
    fresh();
    await named("schedule-add picker: Schedule / Choose a project", async () => {
      const { utils, label } = await labelOnLeave(
        "/my/projects?from=schedule-add",
        <ProjectsApp initial={[]} mode="schedule-add" />,
      );
      expect(crumbs(utils.container)).toEqual(["/my/schedule", "[H1:Choose a project]"]);
      expect(label).toBe("Choose a project");
    });
    fresh();
    await named("/my/project/[name]: Home / Projects / ⟨name⟩ (h1, truncated, full name in title), label = the name", async () => {
      const path = `/my/project/${encodeURIComponent(LONG)}`;
      const { utils, label } = await labelOnLeave(path, <ProjectExec name={LONG} />);
      expect(crumbs(utils.container)).toEqual(["/", "/my/projects", `[H1:${LONG}]`]);
      const h1 = utils.container.querySelector("h1")!;
      expect(h1.querySelector('[aria-hidden="true"]')?.textContent).toBe("-Volumes-G…-code-cli");
      expect(h1.querySelector(".sr-only")?.textContent).toBe(LONG);
      expect(label).toBe(LONG);
      // The actions slot is kept, beside the nav.
      expect(utils.container.querySelector('a[aria-label="Project config"]')).not.toBeNull();
    });
    fresh();
    await named("/my/project/[name]/config: Home / Projects / ⟨name⟩ / Config (h1), label 'Config · ⟨name⟩'", async () => {
      const { utils, label } = await labelOnLeave("/my/project/foo/config", <ProjectConfig name="foo" initial={CONFIG_INITIAL} />);
      expect(crumbs(utils.container)).toEqual(["/", "/my/projects", "/my/project/foo", "[H1:Project config: foo]"]);
      expect(utils.container.querySelector("h1")!.textContent).toBe("Config");
      expect(label).toBe("Config · foo");
    });
    fresh();
    await named("the not-found config still shows the trail", async () => {
      unpin = pinUrl("http://localhost/my/project/nope/config");
      const { container } = render(<ProjectConfig name="nope" initial={{ success: false, message: "Project not found." } as any} />);
      await act(() => {}, 10);
      expect(crumbs(container)).toEqual(["/", "/my/projects", "/my/project/nope", "[H1:Project config: nope]"]);
    });
  });

  it("the crumb of the page one came from is marked", async () => {
    await named("the picker's way back: from Sessions → ↩ on the Sessions crumb (key includes the query)", async () => {
      const here = "/my/projects?from=session-create";
      wayBack.recordNavigation("/my/sessions", here);
      unpin = pinUrl("http://localhost" + here);
      const { container } = render(<ProjectsApp initial={[]} mode="session-create" />);
      await act(() => {}, 10);
      expect(container.querySelector("[data-crumb-origin]")?.getAttribute("href")).toBe("/my/sessions");
    });
    fresh();
    await named("config reached from its project: ↩ on the project crumb", async () => {
      wayBack.recordNavigation("/my/project/foo", "/my/project/foo/config");
      unpin = pinUrl("http://localhost/my/project/foo/config");
      const { container } = render(<ProjectConfig name="foo" initial={CONFIG_INITIAL} />);
      await act(() => {}, 10);
      const origin = container.querySelector("[data-crumb-origin]")!;
      expect(origin.getAttribute("href")).toBe("/my/project/foo");
      expect(origin.querySelector("[data-crumb-marker]")).not.toBeNull();
    });
  });

  it("no hand-made back link in either branch: the breadcrumb is the way out (B4d)", async () => {
    unpin = pinUrl("http://localhost/my/project/foo/config");
    const found = render(<ProjectConfig name="foo" initial={CONFIG_INITIAL} />);
    await act(() => {}, 10);
    expect(found.container.textContent).not.toContain("Back to select project");
    expect(found.container.textContent).not.toContain("←");
    cleanIt({ withoutJsdom: true });
    const missing = render(<ProjectConfig name="nope" initial={{ success: false, message: "Project not found." } as any} />);
    await act(() => {}, 10);
    expect(missing.container.textContent).not.toContain("Back to select project");
    expect(missing.container.textContent).toContain("Project not found.");
    // The only links outside the nav would be hand-made back links: there are none.
    const outside = [...missing.container.querySelectorAll("a")].filter((a) => !a.closest("nav"));
    expect(outside).toHaveLength(0);
  });
});
