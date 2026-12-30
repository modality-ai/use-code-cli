import { afterEach, describe, expect, it } from "bun:test";
import { render, screen, cleanIt } from "reshow-unit";
import HelpPage from "../page";

afterEach(() => cleanIt({ withoutJsdom: true }));

describe("HelpPage", () => {
  it("renders the server heading", () => {
    render(HelpPage());
    expect(screen().getByText(/use-code-cli server/i)).toBeTruthy();
  });

  it("lists the endpoints", () => {
    render(HelpPage());
    expect(screen().getByText(/GET \/my\/sessions/i)).toBeTruthy();
    expect(screen().getByText(/GET \/design/i)).toBeTruthy();
  });

});
