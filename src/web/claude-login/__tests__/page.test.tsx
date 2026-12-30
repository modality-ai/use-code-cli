import { afterEach, describe, expect, it } from "bun:test";
import { render, screen, cleanIt } from "reshow-unit";
import ClaudeLoginPage from "../page";
import { named } from "../../../lib/__tests__/named-cases";

afterEach(() => cleanIt({ withoutJsdom: true }));

describe("ClaudeLoginPage", () => {
  it("shows the heading and the status, or that there is none", async () => {
    await named("renders status summary when status provided", async () => {
      render(ClaudeLoginPage({ status: { loggedIn: true, mode: "claudeai" } } as any));
      expect(screen().getByText(/loggedIn/i)).toBeTruthy();
    });
    cleanIt({ withoutJsdom: true });
    await named("shows unavailable when no status", async () => {
      render(ClaudeLoginPage({ status: null } as any));
      expect(screen().getByText(/Status unavailable/i)).toBeTruthy();
    });
    cleanIt({ withoutJsdom: true });
    await named("renders the login heading", async () => {
      render(ClaudeLoginPage({ status: null } as any));
      expect(screen().getByText(/Claude Code Login/i)).toBeTruthy();
    });
  });
});
