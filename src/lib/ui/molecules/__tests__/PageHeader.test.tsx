import React from "react";
import { afterEach, describe, expect, it } from "bun:test";
import { render, cleanIt } from "reshow-unit";
import PageHeader from "../PageHeader";
import { inTurn } from "../../../__tests__/named-cases";

const tearDown = () => cleanIt({ withoutJsdom: true });
afterEach(tearDown);

const TRAIL = [
  { label: "Home", href: "/" },
  { label: "Projects", href: "/my/projects" },
  { label: "a-very-long-project-name-for-the-header", title: "a-very-long-project-name-for-the-header", truncate: true },
];

describe("PageHeader", () => {
  it("the trail, the h1 and the actions, with no wrapper when there are none", () => inTurn({
    "renders the trail as a breadcrumb, a truncating h1 with a full-name title, and the actions beside the nav": () => {
      const { container } = render(
        <PageHeader trail={TRAIL} actions={<a href="/action" aria-label="Action">A</a>} />,
      );
      const nav = container.querySelector('nav[aria-label="Breadcrumb"]') as HTMLElement;
      expect([...nav.querySelectorAll("ol > li a")].map((a) => a.getAttribute("href"))).toEqual(["/", "/my/projects"]);
      const h1 = nav.querySelector('h1[aria-current="page"]') as HTMLHeadingElement;
      expect(h1.getAttribute("title")).toBe(TRAIL[2]!.label);
      expect(h1.className).toContain("truncate");
      expect(h1.className).toContain("min-w-0");
      // Middle-truncated visibly, full name for screen readers.
      expect(h1.querySelector(".sr-only")?.textContent).toBe(TRAIL[2]!.label);
      expect(container.querySelectorAll("h1").length).toBe(1);
      // The actions are commands, not places: outside the nav.
      const action = container.querySelector('a[href="/action"]')!;
      expect(nav.contains(action)).toBe(false);
    },
    "renders no action wrapper without actions": () => {
      const { container } = render(<PageHeader trail={[{ label: "Home", href: "/" }, { label: "T" }]} />);
      const wrapper = container.firstElementChild as HTMLElement;
      expect(wrapper.children.length).toBe(1);
      expect(wrapper.firstElementChild!.tagName).toBe("NAV");
    },
  }, tearDown));

  it("passes returnFor through, turning on the way-back mode", () => {
    const { container } = render(<PageHeader trail={TRAIL} returnFor="/my/project/x" />);
    expect(container.querySelector("nav")!.className).toContain("min-h-11");
  });
});
