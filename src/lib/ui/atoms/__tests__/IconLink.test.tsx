import React from "react";
import { afterEach, describe, expect, it } from "bun:test";
import { cleanup } from "@testing-library/react";
import { render } from "reshow-unit";
import IconLink from "../IconLink";
import { ChatPlusIcon } from "../../../web/icons";

afterEach(() => cleanup());

describe("IconLink", () => {
  it("renders an anchor with href, title and aria-label from the label", () => {
    const { container } = render(<IconLink href="/target" label="Create session" icon={<ChatPlusIcon />} />);
    const link = container.querySelector("a") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("/target");
    expect(link.getAttribute("title")).toBe("Create session");
    expect(link.getAttribute("aria-label")).toBe("Create session");
    expect(link.querySelector("svg")).not.toBeNull();
  });

  it("carries the 44px hit target and rest/hover/focus classes", () => {
    const { container } = render(<IconLink href="/target" label="X" icon={<ChatPlusIcon />} />);
    const cls = (container.querySelector("a") as HTMLAnchorElement).className;
    for (const c of [
      "inline-flex",
      "h-11",
      "w-11",
      "rounded-sm",
      "border-transparent",
      "text-text-muted",
      "hover:border-border",
      "hover:bg-surface",
      "hover:text-text-primary",
      "focus-visible:ring-2",
      "focus-visible:ring-focus",
      "focus-visible:ring-offset-2",
      "focus-visible:ring-offset-paper",
    ]) expect(cls).toContain(c);
  });

  it("appends a caller className", () => {
    const { container } = render(<IconLink href="/target" label="X" icon={<ChatPlusIcon />} className="ml-2" />);
    expect((container.querySelector("a") as HTMLAnchorElement).className).toContain("ml-2");
  });
});
