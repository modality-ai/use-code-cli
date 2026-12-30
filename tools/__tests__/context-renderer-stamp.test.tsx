import { describe, expect, it } from "bun:test";
import { renderToString } from "react-dom/server";
import { render } from "reshow-unit";
import { ShellPathContext } from "../../src/lib/web/shell-path";

describe("ShellPathContext renderer stamp cleared between tests", () => {
  it("server-then-client renders do not log multiple renderers", () => {
    const errors: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => errors.push(args);
    try {
      renderToString(<ShellPathContext.Provider value="/my/trash">ok</ShellPathContext.Provider>);
      render(<ShellPathContext.Provider value="/my/trash">ok</ShellPathContext.Provider>);
    } finally {
      console.error = original;
    }
    expect(errors).toEqual([]);
  });
});
