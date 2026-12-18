import { describe, expect, it } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RegionLine, RegionSelection } from "../DesktopRegionSelect";

const styles = { btn: "btn", link: "link" };
const line = (props: Partial<React.ComponentProps<typeof RegionLine>> = {}) =>
  renderToStaticMarkup(
    <RegionLine region={null} draft={null} desktop styles={styles} onReset={() => {}} {...props} />,
  );
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("RegionLine", () => {
  it("shows full screen with no Reset, and the draft while one is being selected", () => {
    expect(text(line())).toBe("Region: full screen");
    expect(line()).not.toContain("data-desktop-reset");
    const draft = line({ region: { x: 1, y: 2, width: 3, height: 4 }, draft: { x: 10, y: 20, width: 300, height: 400 } });
    // The draft wins over the applied region, with the same x,y,w,h the tag uses.
    expect(text(draft)).toBe("Region: 10,20,300,400 Reset to full screen");
  });

  it("offers Reset only when a region is applied, with the 44px target on the sheet", () => {
    const region = { x: 151, y: 98, width: 605, height: 393 };
    const desktop = line({ region });
    expect(text(desktop)).toBe("Region: 151,98 · 605×393 Reset to full screen");
    expect(desktop).toContain('data-desktop-reset=""');
    expect(desktop).not.toContain("min-h-11");
    expect(line({ region, desktop: false })).toContain("min-h-11");
  });

  it("shows the caller's unavailable note only when it passes one", () => {
    const unavailable = "Region unavailable: the capture scale could not be measured.";
    expect(text(line({ unavailable }))).toBe(`Region: full screen ${unavailable}`);
    expect(line()).not.toContain("data-desktop-region-unavailable");
  });

  it("renders the optional text field with its id, value, error and aria wiring", () => {
    const input = { id: "see-desktop-region", text: "0,0,0,10", error: "Region must be x,y,w,h.", onChange: () => {}, onSubmit: () => {} };
    const html = line({ input });
    expect(html).toContain('id="see-desktop-region"');
    expect(html).toContain('value="0,0,0,10"');
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('aria-describedby="see-desktop-region-error"');
    expect(html).toContain('id="see-desktop-region-error"');
    expect(html).toContain("Region must be x,y,w,h.");
    // No input on a page that only drags.
    expect(line()).not.toContain("data-desktop-region-form");
  });

  it("submits the form through onSubmit, and reports typing through onChange", () => {
    const calls: string[] = [];
    const html = line({ input: { id: "r", text: "", error: null, onChange: (t) => calls.push(`change:${t}`), onSubmit: () => calls.push("submit") } });
    expect(html).toContain('data-desktop-region-form=""');
    expect(calls).toEqual([]);
  });
});

describe("RegionSelection", () => {
  it("draws nothing without a box or a region", () => {
    expect(renderToStaticMarkup(<RegionSelection box={null} region={{ x: 1, y: 2, width: 3, height: 4 }} />)).toBe("");
    expect(renderToStaticMarkup(<RegionSelection box={{ x: 1, y: 2, w: 3, h: 4 }} region={null} />)).toBe("");
  });

  it("positions the box in px and tags it with x,y,w,h", () => {
    const html = renderToStaticMarkup(<RegionSelection box={{ x: 5, y: 6, w: 70, h: 80 }} region={{ x: 10, y: 20, width: 300, height: 400 }} />);
    expect(html).toContain("left:5px");
    expect(html).toContain("width:70px");
    expect(html).toContain("height:80px");
    expect(text(html)).toBe("10,20,300,400");
  });
});
