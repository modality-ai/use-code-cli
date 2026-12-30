import React from "react";
import { afterEach, describe, expect, it } from "bun:test";
import { act, render, cleanIt } from "reshow-unit";
import ProjectsApp from "../ProjectsApp.client";
import { named } from "../../../../lib/__tests__/named-cases";

const projects = [
  { dir: "alpha/repo", cwd: "/w/alpha/repo", sessions: 2, active: 1 },
  { dir: "beta/repo", cwd: "/w/beta/repo", sessions: 1, active: 0 },
];

const query = (container: HTMLElement, selector: string) => container.querySelector(selector) as HTMLElement | null;

afterEach(() => cleanIt({ withoutJsdom: true }));

describe("ProjectsApp schedule picker", () => {
  it("each card links to the add page with the project's real cwd", async () => {
    await named("shows a picker heading, back link, filter, and per-card add links", async () => {
      const result = render(<ProjectsApp initial={projects} mode="schedule-add" />);
      const container = result.container as HTMLElement;
      // Phase 20 §2: the picker lives under Schedule: "Schedule / Choose a project".
      expect(container.querySelector("h1")?.textContent).toBe("Choose a project");
      expect(query(container, 'a[href="/my/schedule"]')).not.toBeNull();
      expect(query(container, "#project-filter")).not.toBeNull();

      const addLinks = [...container.querySelectorAll('a[href^="/my/schedule/add?project="]')];
      expect(addLinks.length).toBe(2);
      expect(addLinks[0]?.getAttribute("href")).toBe("/my/schedule/add?project=%2Fw%2Falpha%2Frepo");
      expect(addLinks[1]?.getAttribute("href")).toBe("/my/schedule/add?project=%2Fw%2Fbeta%2Frepo");

      // The calendar icon is decorative; the link keeps a clear accessible name.
      for (const link of addLinks) {
        const icon = link.querySelector("svg");
        expect(icon).not.toBeNull();
        expect(icon?.getAttribute("aria-hidden")).toBe("true");
        expect(link.textContent?.trim()).toBe("Add schedule item →");
      }
    });
    cleanIt({ withoutJsdom: true });
    await named("uses the real cwd for the add link, not the encoded dir", async () => {
      const result = render(
        <ProjectsApp
          initial={[{ dir: "-w-alpha", cwd: "/w/alpha", sessions: 1, active: 0, scheduleCount: 1 }]}
          mode="schedule-add"
        />,
      );
      const container = result.container as HTMLElement;
      const link = query(container, 'a[href^="/my/schedule/add?project="]');
      expect(link?.getAttribute("href")).toBe("/my/schedule/add?project=%2Fw%2Falpha");
      expect(container.textContent).toContain("/w/alpha");
      expect(container.textContent).not.toContain("-w-alpha");
    });
  });

  it("the filter narrows the list in both modes, and a miss says so", async () => {
    await named("filters the long project list by path", async () => {
      const result = render(<ProjectsApp initial={projects} mode="schedule-add" />);
      const container = result.container as HTMLElement;
      const filter = query(container, "#project-filter") as HTMLInputElement;
      const EventCtor = (filter.ownerDocument.defaultView as any)?.Event ?? Event;
      await act(() => {
        filter.value = "beta";
        filter.dispatchEvent(new EventCtor("input", { bubbles: true }));
      });
      expect(container.textContent).toContain("beta/repo");
      expect(container.textContent).not.toContain("alpha/repo");
      expect(container.querySelectorAll('a[href^="/my/schedule/add?project="]').length).toBe(1);
    });
    cleanIt({ withoutJsdom: true });
    await named("browse mode: typing in the filter narrows the list, and a miss says so (B4e)", async () => {
      const result = render(<ProjectsApp initial={projects} />);
      const container = result.container as HTMLElement;
      const filter = query(container, "#project-filter") as HTMLInputElement;
      expect(container.querySelector('label[for="project-filter"]')?.textContent).toBe("Filter projects");
      const EventCtor = (filter.ownerDocument.defaultView as any)?.Event ?? Event;
      const type = async (value: string) =>
        act(() => {
          filter.value = value;
          filter.dispatchEvent(new EventCtor("input", { bubbles: true }));
        });
      const cards = () => [...container.querySelectorAll('a[href^="/my/project/"]')].map((a) => a.textContent);
      expect(cards()).toEqual(["/w/alpha/repo", "/w/beta/repo"]);
      await type("beta");
      expect(cards()).toEqual(["/w/beta/repo"]);
      await type(" ALPHA ");
      expect(cards()).toEqual(["/w/alpha/repo"]);
      await type("zzz");
      expect(cards()).toEqual([]);
      expect(container.textContent).toContain("No projects match “zzz”.");
      await type("");
      expect(cards()).toHaveLength(2);
    });
  });

  it("a card counts its schedule items, only when it has some", async () => {
    await named("shows a schedule icon with a count only when scheduleCount > 0", async () => {
      const withSchedules = [
        { dir: "alpha/repo", cwd: "/w/alpha/repo", sessions: 2, active: 1, scheduleCount: 3 },
        { dir: "beta/repo", cwd: "/w/beta/repo", sessions: 1, active: 0, scheduleCount: 0 },
      ];
      const result = render(<ProjectsApp initial={withSchedules} />);
      const container = result.container as HTMLElement;

      const badges = [...container.querySelectorAll('[aria-label$="schedule item"], [aria-label$="schedule items"]')];
      expect(badges.length).toBe(1);
      const badge = badges[0] as HTMLElement;
      expect(badge.getAttribute("aria-label")).toBe("3 schedule items");
      expect(badge.getAttribute("title")).toBe("3 schedule items");
      expect(badge.querySelector("svg")).not.toBeNull();
      expect(badge.textContent).toBe("3");
    });
    cleanIt({ withoutJsdom: true });
    await named("uses the singular label for one schedule item", async () => {
      const result = render(
        <ProjectsApp initial={[{ dir: "alpha", cwd: "/w/alpha", sessions: 1, active: 0, scheduleCount: 1 }]} />,
      );
      const container = result.container as HTMLElement;
      expect(container.querySelector('[aria-label="1 schedule item"]')).not.toBeNull();
    });
  });

  it("browse mode: plain cards with a filter, or 'No projects found.'", async () => {
    await named("keeps the ordinary projects list unchanged", async () => {
      const result = render(<ProjectsApp initial={projects} />);
      const container = result.container as HTMLElement;
      expect(container.querySelector("h1")?.textContent).toBe("Projects");
      expect(query(container, 'a[href="/my/schedule"]')).toBeNull();
      // B4e (user request): browse mode filters too; its cards stay plain links.
      expect(query(container, "#project-filter")).not.toBeNull();
      expect(container.querySelectorAll('a[href^="/my/schedule/add?project="]').length).toBe(0);
    });
    cleanIt({ withoutJsdom: true });
    await named("browse mode with no projects: 'No projects found.' and no filter", async () => {
      const result = render(<ProjectsApp initial={[]} />);
      const container = result.container as HTMLElement;
      expect(container.textContent).toContain("No projects found.");
      expect(query(container, "#project-filter")).toBeNull();
    });
  });
});

describe("ProjectsApp session-create picker", () => {
  it("shows the session-create copy, back link, filter, and per-card pills", () => {
    const result = render(<ProjectsApp initial={projects} mode="session-create" />);
    const container = result.container as HTMLElement;
    // Phase 20 §2: "Sessions / Choose a project"; the help line keeps the purpose.
    expect(container.querySelector("h1")?.textContent).toBe("Choose a project");
    expect(query(container, 'nav[aria-label="Breadcrumb"] a[href="/my/sessions"]')?.textContent?.replace("‹", "")).toBe("Sessions");
    expect(container.textContent).toContain("Pick a project, then start a session in it.");
    expect(query(container, "#project-filter")).not.toBeNull();

    const links = [...container.querySelectorAll('a[href^="/my/sessions/new?project="]')] as HTMLAnchorElement[];
    expect(links.length).toBe(2);
    expect(links[0]!.getAttribute("href")).toBe("/my/sessions/new?project=%2Fw%2Falpha%2Frepo");
    expect(links[1]!.getAttribute("href")).toBe("/my/sessions/new?project=%2Fw%2Fbeta%2Frepo");
    for (const link of links) {
      expect(link.textContent?.trim()).toBe("New session →");
      expect(link.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
      // Same pill treatment as the schedule picker.
      expect(link.className).toContain("rounded-pill");
      expect(link.className).toContain("border-teal-line");
      expect(link.className).toContain("bg-teal-soft");
    }
    // Schedule pills are not shown in session-create mode.
    expect(container.querySelectorAll('a[href^="/my/schedule/add?project="]').length).toBe(0);
  });
});
