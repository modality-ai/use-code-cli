import { afterEach, describe, expect, it } from "bun:test";
import { render, screen, cleanIt } from "reshow-unit";
import DesignPage from "../page";

afterEach(() => cleanIt({ withoutJsdom: true }));

describe("DesignPage", () => {
  it("renders the provided rendered html inside an article", () => {
    render(DesignPage({ rendered: "<p>hello design</p>" } as any));
    expect(screen().getByText(/hello design/i)).toBeTruthy();
  });
});
