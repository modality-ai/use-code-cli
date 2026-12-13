import { afterEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import React from "react";
import { render } from "reshow-unit";
import Breadcrumb from "../Breadcrumb";

afterEach(() => cleanup());

describe("Breadcrumb", () => {
  it("renders a labelled nav with link items, separators, and a default h1 current item", () => {
    const { container } = render(
      <Breadcrumb className="mb-4 flex items-center gap-2" items={[
        { label: "Home", href: "/" },
        { label: "Sessions" },
      ]} />,
    );
    const nav = container.querySelector('nav[aria-label="Breadcrumb"]') as HTMLElement;
    expect(nav).not.toBeNull();
    expect(nav.className).toBe("mb-4 flex items-center gap-2");

    const home = nav.querySelector('a[href="/"]') as HTMLAnchorElement;
    expect(home).not.toBeNull();
    expect(home.textContent).toBe("Home");
    expect(home.className).toContain("text-xs text-accent-collaboration hover:underline");
    expect(home.className).toContain("focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus");

    const h1 = nav.querySelector("h1") as HTMLElement;
    expect(h1).not.toBeNull();
    expect(h1.textContent).toBe("Sessions");
    expect(h1.className).toBe(
      "text-[28px] font-semibold leading-8 tracking-[-0.02em] font-display text-balance text-text-primary",
    );

    const separators = [...nav.querySelectorAll('[aria-hidden="true"]')];
    expect(separators.length).toBe(1);
    expect(separators[0]!.textContent).toBe("/");
  });

  it("renders the current item as a span when currentAs is span", () => {
    const { container } = render(
      <Breadcrumb currentAs="span" items={[
        { label: "Home", href: "/" },
        { label: "Schedule", href: "/my/schedule" },
        { label: "Evening walk" },
      ]} />,
    );
    const nav = container.querySelector('nav[aria-label="Breadcrumb"]') as HTMLElement;
    expect(nav.querySelector("h1")).toBeNull();

    const current = nav.querySelector("span.truncate") as HTMLElement;
    expect(current).not.toBeNull();
    expect(current.textContent).toBe("Evening walk");
    expect(current.className).toBe("truncate text-xs font-medium text-text-muted");

    const schedule = [...nav.querySelectorAll("a")].find(
      (node) => node.textContent === "Schedule",
    ) as HTMLAnchorElement | undefined;
    expect(schedule?.getAttribute("href")).toBe("/my/schedule");
    expect(nav.querySelectorAll('[aria-hidden="true"]').length).toBe(2);
  });

  it("honours title attributes and ignores href on the current item", () => {
    const { container } = render(
      <Breadcrumb items={[
        { label: "Home", href: "/", title: "Home page" },
        { label: "Trash", href: "/my/trash", title: "Trash" },
      ]} />,
    );
    const nav = container.querySelector('nav[aria-label="Breadcrumb"]') as HTMLElement;
    const home = nav.querySelector('a[href="/"]') as HTMLAnchorElement;
    expect(home.getAttribute("title")).toBe("Home page");
    expect(nav.querySelector('a[href="/my/trash"]')).toBeNull();

    const h1 = nav.querySelector("h1") as HTMLElement;
    expect(h1.textContent).toBe("Trash");
    expect(h1.getAttribute("title")).toBe("Trash");
  });

  it("renders trailing children after the current item", () => {
    const { container } = render(
      <Breadcrumb items={[{ label: "Home", href: "/" }, { label: "Schedule" }]}>
        <span className="ml-auto">3 scheduled</span>
      </Breadcrumb>,
    );
    const nav = container.querySelector('nav[aria-label="Breadcrumb"]') as HTMLElement;
    expect(nav.textContent).toContain("3 scheduled");

    const h1 = nav.querySelector("h1") as HTMLElement;
    const trailing = nav.querySelector("span.ml-auto") as HTMLElement;
    expect(trailing).not.toBeNull();
    expect(h1.nextElementSibling).toBe(trailing);
  });

  it("lets the caller replace the current item classes", () => {
    const { container } = render(
      <Breadcrumb currentClassName="text-2xl font-semibold font-display" items={[
        { label: "Home", href: "/" },
        { label: "Sessions" },
      ]} />,
    );
    const h1 = container.querySelector("h1") as HTMLElement;
    expect(h1.className).toBe("text-2xl font-semibold font-display");
  });
});
