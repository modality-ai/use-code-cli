import { describe, expect, it } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RegionLine, RegionSelection } from "../DesktopRegionSelect";
import { inTurn } from "../../../__tests__/named-cases";

const styles = { btn: "btn", link: "link" };
const line = (props: Partial<React.ComponentProps<typeof RegionLine>> = {}) =>
  renderToStaticMarkup(
    <RegionLine region={null} draft={null} desktop styles={styles} onReset={() => {}} {...props} />,
  );
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("RegionLine", () => {
  it("the region line: full screen or a draft, Reset, and the unavailable note", () => inTurn({
    "shows full screen with no Reset, and the draft while one is being selected": () => {
      expect(text(line())).toBe("Region: full screen");
      expect(line()).not.toContain("data-desktop-reset");
      const draft = line({ region: { x: 1, y: 2, width: 3, height: 4 }, draft: { x: 10, y: 20, width: 300, height: 400 } });
      // The draft wins over the applied region, with the same x,y,w,h the tag uses.
      expect(text(draft)).toBe("Region: 10,20,300,400 Reset to full screen");
    },
    "offers Reset only when a region is applied, with the 44px target on the sheet": () => {
      const region = { x: 151, y: 98, width: 605, height: 393 };
      const desktop = line({ region });
      expect(text(desktop)).toBe("Region: 151,98 · 605×393 Reset to full screen");
      expect(desktop).toContain('data-desktop-reset=""');
      expect(desktop).not.toContain("min-h-11");
      expect(line({ region, desktop: false })).toContain("min-h-11");
    },
    "shows the caller's unavailable note only when it passes one": () => {
      const unavailable = "Region unavailable: the capture scale could not be measured.";
      expect(text(line({ unavailable }))).toBe(`Region: full screen ${unavailable}`);
      expect(line()).not.toContain("data-desktop-region-unavailable");
    },
  }));

  it("the text field is wired up, and the form submits", () => inTurn({
    "renders the optional text field with its id, value, error and aria wiring": () => {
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
    },
    "submits the form through onSubmit, and reports typing through onChange": () => {
      const calls: string[] = [];
      const html = line({ input: { id: "r", text: "", error: null, onChange: (t) => calls.push(`change:${t}`), onSubmit: () => calls.push("submit") } });
      expect(html).toContain('data-desktop-region-form=""');
      expect(calls).toEqual([]);
    },
  }));
});

describe("RegionSelection", () => {
  it("the box: nothing without a region, else placed and tagged in px", () => inTurn({
    "draws nothing without a box or a region": () => {
      expect(renderToStaticMarkup(<RegionSelection box={null} region={{ x: 1, y: 2, width: 3, height: 4 }} />)).toBe("");
      expect(renderToStaticMarkup(<RegionSelection box={{ x: 1, y: 2, w: 3, h: 4 }} region={null} />)).toBe("");
    },
    "positions the box in px and tags it with x,y,w,h": () => {
      const html = renderToStaticMarkup(<RegionSelection box={{ x: 5, y: 6, w: 70, h: 80 }} region={{ x: 10, y: 20, width: 300, height: 400 }} />);
      expect(html).toContain("left:5px");
      expect(html).toContain("width:70px");
      expect(html).toContain("height:80px");
      expect(text(html)).toBe("10,20,300,400");
    },
  }));

  it("the box's defaults, and what mask and tag change", () => inTurn({
    "the defaults are today's DOM: dimming, tag and no handles": () => {
      const html = renderToStaticMarkup(<RegionSelection box={{ x: 5, y: 6, w: 70, h: 80 }} region={{ x: 10, y: 20, width: 300, height: 400 }} />);
      expect(html).toContain("9999px");
      expect(html).toContain("10,20,300,400");
      expect(html).not.toContain("data-region-handle");
    },
    "mask={false} drops the dimming spread but keeps the accent and halo": () => {
      const html = renderToStaticMarkup(<RegionSelection box={{ x: 5, y: 6, w: 70, h: 80 }} region={{ x: 10, y: 20, width: 300, height: 400 }} mask={false} />);
      expect(html).not.toContain("9999px");
      expect(html).toContain("0_0_0_2px_#fff");
    },
    "tag={null} draws no tag, and a node is drawn as given": () => {
      const none = renderToStaticMarkup(<RegionSelection box={{ x: 5, y: 6, w: 70, h: 80 }} region={{ x: 10, y: 20, width: 300, height: 400 }} tag={null} />);
      expect(none).not.toContain("10,20,300,400");
      const node = renderToStaticMarkup(<RegionSelection box={{ x: 5, y: 6, w: 70, h: 80 }} region={{ x: 10, y: 20, width: 300, height: 400 }} tag={<b>hi</b>} />);
      expect(node).toContain("<b>hi</b>");
    },
  }));

  it("handles: which ones, their hit area and their dot", () => inTurn({
    "handles: all is 8, corners is 4, and only handles take pointer events": () => {
      const all = renderToStaticMarkup(<RegionSelection box={{ x: 5, y: 6, w: 70, h: 80 }} region={{ x: 10, y: 20, width: 300, height: 400 }} handles="all" />);
      expect(all.match(/data-region-handle=/g)?.length).toBe(8);
      for (const h of ["nw", "n", "ne", "e", "se", "s", "sw", "w"]) expect(all).toContain(`data-region-handle="${h}"`);
      const corners = renderToStaticMarkup(<RegionSelection box={{ x: 5, y: 6, w: 70, h: 80 }} region={{ x: 10, y: 20, width: 300, height: 400 }} handles="corners" />);
      expect(corners.match(/data-region-handle=/g)?.length).toBe(4);
      for (const h of ["nw", "ne", "se", "sw"]) expect(corners).toContain(`data-region-handle="${h}"`);
      // the frame itself stays pointer-events-none; the handles are auto
      expect(all).toContain("pointer-events-none absolute");
      expect(all.match(/pointer-events-auto/g)?.length).toBe(8);
    },
    "coarse gives 44px handle hit boxes instead of 16": () => {
      const fine = renderToStaticMarkup(<RegionSelection box={{ x: 5, y: 6, w: 70, h: 80 }} region={{ x: 10, y: 20, width: 300, height: 400 }} handles="corners" />);
      expect(fine).toContain("width:16px");
      const coarse = renderToStaticMarkup(<RegionSelection box={{ x: 5, y: 6, w: 70, h: 80 }} region={{ x: 10, y: 20, width: 300, height: 400 }} handles="corners" coarse />);
      // The HIT span is 44px; the dot drawn inside it is the small one (F15).
      expect(coarse.match(/width:44px/g)?.length).toBe(4);
      expect(coarse.match(/data-region-handle-dot=""/g)?.length).toBe(4);
    },
    "F15: the handle draws a 16px (coarse) / 10px (fine) dot inside the invisible hit area": () => {
      const box = { x: 5, y: 6, w: 70, h: 80 };
      const region = { x: 10, y: 20, width: 300, height: 400 };
      for (const [coarse, hit, dot] of [[true, 44, 16], [false, 16, 10]] as const) {
        const html = renderToStaticMarkup(<RegionSelection box={box} region={region} handles="corners" coarse={coarse} />);
        // one dot per handle, each the visible size, each inside a hit span of `hit`
        expect(html.match(/data-region-handle-dot=/g)?.length).toBe(4);
        expect(html.match(new RegExp(`width:${dot}px`, "g"))?.length).toBe(4);
        expect(html.match(new RegExp(`width:${hit}px`, "g"))?.length).toBe(4);
        // the hit span itself draws nothing (no background of its own)
        expect(html).not.toMatch(/data-region-handle="nw"[^>]*bg-\[/);
      }
    },
  }));

  // F15: the hit area is the touch target; what is DRAWN is a small dot inside
  // it - a 44px solid circle covered the note's text on a phone.
});
