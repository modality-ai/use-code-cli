import React from "react";
import { afterEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import { render } from "reshow-unit";
import PageHeader from "../PageHeader";

afterEach(() => cleanup());

describe("PageHeader", () => {
  it("renders the back link, a truncated title with a full-title tooltip, and actions", () => {
    const { container } = render(
      <PageHeader
        backHref="/my/projects"
        backLabel="← Back to projects"
        title="Project: a-very-long-name"
        actions={<a href="/action" aria-label="Action">A</a>}
      />,
    );
    const back = container.querySelector('a[href="/my/projects"]') as HTMLAnchorElement;
    expect(back.textContent).toBe("← Back to projects");
    const h1 = container.querySelector("h1") as HTMLHeadingElement;
    expect(h1.textContent).toBe("Project: a-very-long-name");
    expect(h1.getAttribute("title")).toBe("Project: a-very-long-name");
    expect(h1.className).toContain("truncate");
    expect(h1.className).toContain("min-w-0");
    expect(container.querySelector('a[href="/action"]')).not.toBeNull();
  });

  it("renders no action wrapper without actions", () => {
    const { container } = render(<PageHeader backHref="/" backLabel="Home" title="T" />);
    expect(container.querySelectorAll("div").length).toBe(1);
  });
});
