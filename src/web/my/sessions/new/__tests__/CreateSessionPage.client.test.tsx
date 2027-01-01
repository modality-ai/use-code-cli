import React from "react";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, render, waitFor, cleanIt } from "reshow-unit";
import CreateSessionPage from "../CreateSessionPage.client";
import { named } from "../../../../../lib/__tests__/named-cases";

const PROJECT = "/repo/use-code-cli";
const SID = "123e4567-e89b-42d3-a456-426614174000";

let navigated: string | null = null;
let postedBodies: unknown[] = [];
let requestedUrls: string[] = [];
let originalFetch: typeof fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function installFetch(handler: (url: string) => Response | Promise<Response>) {
  globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.includes("/my/api/session/reopen") && typeof init?.body === "string") {
      postedBodies.push(JSON.parse(init.body));
    }
    return handler(url);
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  navigated = null;
  postedBodies = [];
  requestedUrls = [];
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  cleanIt({ withoutJsdom: true });
  globalThis.fetch = originalFetch;
});

const mount = async (props: Partial<React.ComponentProps<typeof CreateSessionPage>> = {}) => {
  let result!: ReturnType<typeof render>;
  await act(() => {
    result = render(
      <CreateSessionPage
        project={PROJECT}
        agentBin="/opt/homebrew/bin/claude"
        agentBinSource="project"
        namePlaceholder="use-code-cli-1219-2152"
        navigate={(href) => { navigated = href; }}
        {...props}
      />,
    );
  });
  return result;
};

const field = (container: HTMLElement, id: string) => container.querySelector(`#${id}`) as HTMLInputElement;
const createButton = (container: HTMLElement) => container.querySelector('button[type="submit"]') as HTMLButtonElement;
const poButton = (container: HTMLElement) => container.querySelector('[data-testid="fill-po-name"]') as HTMLButtonElement;

async function typeInto(input: HTMLInputElement, value: string) {
  const win = input.ownerDocument.defaultView as any;
  const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
  await act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
}

/** INFO: Runs between two cases of one test. It keeps the current fetch stub, so a case that creates installs its own. */
const fresh = () => {
  cleanIt({ withoutJsdom: true });
  navigated = null;
  postedBodies = [];
  requestedUrls = [];
};
describe("CreateSessionPage", () => {
  it("prefills the agent bin and says where it came from; without one Create waits for a path", async () => {
    await named("prefills the agent bin and shows the project-config caption", async () => {
      const { container } = await mount();
      const agent = field(container, "agent-bin");
      expect(agent.value).toBe("/opt/homebrew/bin/claude");
      expect(agent.placeholder).toBe("");
      expect(container.textContent).toContain("from project config");
      expect(container.querySelector('a[href^="/my/project/"]')?.getAttribute("href")).toBe(
        "/my/project/" + encodeURIComponent(PROJECT) + "/config",
      );
      expect(field(container, "session-name").placeholder).toBe("use-code-cli-1219-2152");
      expect(container.querySelector('[data-testid="selected-project"]')?.textContent).toBe(`Project: ${PROJECT}`);
      expect(container.querySelector('a[href="/my/projects?from=session-create"]')).not.toBeNull();
      expect(createButton(container).disabled).toBe(false);
    });
    fresh();
    await named("uses the global and PATH captions", async () => {
      const global = await mount({ agentBinSource: "user-config", agentBin: "/tmp/global-agent" });
      expect(global.container.textContent).toContain("from use-code-cli config");
      cleanIt({ withoutJsdom: true });
      const path = await mount({ agentBinSource: "path", agentBin: "/usr/bin/claude" });
      expect(path.container.textContent).toContain("found on PATH");
    });
    fresh();
    await named("shows the no-agent placeholder, hides the caption, and disables Create", async () => {
      const { container } = await mount({ agentBin: "", agentBinSource: "none" });
      expect(field(container, "agent-bin").placeholder).toBe("No agent found, enter a path");
      expect(container.textContent).not.toContain("from project config");
      expect(container.textContent).not.toContain("Edit default");
      expect(createButton(container).disabled).toBe(true);
      await typeInto(field(container, "agent-bin"), "/typed/claude");
      expect(createButton(container).disabled).toBe(false);
    });
  });

  it("while creating, the whole form is disabled and says what is starting", async () => {
    await named("disables every input and the button while creating, with a status line", async () => {
      installFetch(() => new Promise<Response>(() => {}));
      const { container } = await mount();
      await act(() => { createButton(container).click(); });
      expect(field(container, "agent-bin").disabled).toBe(true);
      expect(field(container, "session-args").disabled).toBe(true);
      expect(field(container, "session-name").disabled).toBe(true);
      const button = createButton(container);
      expect(button.disabled).toBe(true);
      expect(button.textContent).toContain("Creating…");
      expect(button.getAttribute("aria-busy")).toBe("true");
      const status = container.querySelector('[role="status"]') as HTMLElement;
      expect(status.textContent).toContain("Starting");
      expect(status.textContent).toContain("claude");
      expect(status.textContent).toContain("use-code-cli");
    });
    fresh();
    await named("disables the PO button while creating, like the rest of the form", async () => {
      installFetch(() => new Promise<Response>(() => {}));
      const { container } = await mount({ poName: "po-use-code-cli" });
      await act(() => { createButton(container).click(); });
      expect(poButton(container).disabled).toBe(true);
    });
  });

  it("opens the session, offers it when it is not online yet, or gives the form back with the error", async () => {
    await named("redirects to the session on success", async () => {
      installFetch(() => jsonResponse({ success: true, sessionId: SID, name: "alpha", online: true }));
      const { container } = await mount();
      await act(() => { createButton(container).click(); });
      await waitFor(() => expect(navigated).toBe("/my/session/" + encodeURIComponent(SID)));
    });
    fresh();
    await named("offers Open anyway when the session is not online yet", async () => {
      installFetch(() => jsonResponse({ success: true, sessionId: SID, online: false }));
      const { container } = await mount();
      await act(() => { createButton(container).click(); });
      await waitFor(() => expect(container.textContent).toContain("Session started but not online yet."));
      const link = container.querySelector("a")!;
      const open = [...container.querySelectorAll("a")].find((a) => a.textContent?.includes("Open anyway")) as HTMLAnchorElement;
      expect(open.getAttribute("href")).toBe("/my/session/" + encodeURIComponent(SID));
      expect(navigated).toBeNull();
      expect(createButton(container).disabled).toBe(true);
      expect(link).toBeDefined();
    });
    fresh();
    await named("re-enables the form, keeps the inputs, and shows the server error on failure", async () => {
      installFetch(() => jsonResponse({ success: false, error: 'Agent binary "/usr/local/bin/clade" not found.' }, 500));
      const { container } = await mount();
      await typeInto(field(container, "agent-bin"), "/usr/local/bin/clade");
      await act(() => { createButton(container).click(); });
      await waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
      const alert = container.querySelector('[role="alert"]') as HTMLElement;
      expect(alert.textContent).toBe('Agent binary "/usr/local/bin/clade" not found.');
      expect(alert.className).toContain("border-orange");
      expect(alert.className).toContain("rounded-field");
      expect(field(container, "agent-bin").value).toBe("/usr/local/bin/clade");
      expect(field(container, "agent-bin").disabled).toBe(false);
      expect(createButton(container).disabled).toBe(false);
    });
  });

  it("posts only what the user changed, trimmed", async () => {
    await named("omits agentBin when the field was not touched, and sends a typed name", async () => {
      installFetch(() => jsonResponse({ success: true, sessionId: SID, online: true }));
      const { container } = await mount();
      await typeInto(field(container, "session-name"), "  my name  ");
      await act(() => { createButton(container).click(); });
      await waitFor(() => expect(postedBodies.length).toBe(1));
      expect(postedBodies[0]).toEqual({ project: PROJECT, name: "my name" });
    });
    fresh();
    await named("sends a typed session id as the name: the server looks it up as either", async () => {
      installFetch(() => jsonResponse({ success: true, sessionId: SID, online: true }));
      const { container } = await mount();
      expect(container.querySelector('label[for="session-name"]')!.textContent).toBe("Session name or ID (optional)");
      await typeInto(field(container, "session-name"), `  ${SID} `);
      await act(() => { createButton(container).click(); });
      await waitFor(() => expect(postedBodies.length).toBe(1));
      expect(postedBodies[0]).toEqual({ project: PROJECT, name: SID });
    });
    fresh();
    await named("sends agentBin when it differs from the prefill, and no blank name", async () => {
      installFetch(() => jsonResponse({ success: true, sessionId: SID, online: true }));
      const { container } = await mount();
      await typeInto(field(container, "agent-bin"), "/custom/claude");
      await act(() => { createButton(container).click(); });
      await waitFor(() => expect(postedBodies.length).toBe(1));
      expect(postedBodies[0]).toEqual({ project: PROJECT, agentBin: "/custom/claude" });
    });
    fresh();
    await named("sends trimmed args with the create request", async () => {
      installFetch(() => jsonResponse({ success: true, sessionId: SID, online: true }));
      const { container } = await mount();
      await typeInto(field(container, "session-args"), "  James --model opus  ");
      await act(() => { createButton(container).click(); });
      await waitFor(() => expect(postedBodies.length).toBe(1));
      expect(postedBodies[0]).toEqual({ project: PROJECT, args: "James --model opus" });
    });
    fresh();
    await named("omits blank args", async () => {
      installFetch(() => jsonResponse({ success: true, sessionId: SID, online: true }));
      const { container } = await mount();
      await typeInto(field(container, "session-args"), "   ");
      await act(() => { createButton(container).click(); });
      await waitFor(() => expect(postedBodies.length).toBe(1));
      expect(postedBodies[0]).toEqual({ project: PROJECT });
    });
  });

  it("arguments in Agent bin block Create; a quoted path with spaces does not", async () => {
    await named("warns when Agent bin carries extra arguments, and blocks Create", async () => {
      installFetch(() => jsonResponse({ success: true, sessionId: SID, online: true }));
      const { container } = await mount();
      await typeInto(field(container, "agent-bin"), "/opt/homebrew/bin/claude --model opus");
      const warning = container.querySelector("#agent-bin-warning") as HTMLElement | null;
      expect(warning).not.toBeNull();
      expect(warning!.getAttribute("role")).toBe("alert");
      expect(warning!.textContent).toContain("Args field");
      expect(field(container, "agent-bin").getAttribute("aria-invalid")).toBe("true");
      expect(field(container, "agent-bin").getAttribute("aria-describedby")).toBe("agent-bin-warning");
      expect(createButton(container).disabled).toBe(true);

      await typeInto(field(container, "agent-bin"), "/opt/homebrew/bin/claude");
      expect(container.querySelector("#agent-bin-warning")).toBeNull();
      expect(createButton(container).disabled).toBe(false);
    });
    fresh();
    await named("does not warn for a quoted path containing spaces", async () => {
      const { container } = await mount();
      await typeInto(field(container, "agent-bin"), "'/w/my tools/claude'");
      expect(container.querySelector("#agent-bin-warning")).toBeNull();
      expect(createButton(container).disabled).toBe(false);
    });
  });

  it("shows the agent's --help or its error, and not for an invalid bin", async () => {
    await named("dumps the agent --help output on request", async () => {
      installFetch((url) =>
        url.includes("/my/api/agent/help")
          ? jsonResponse({ success: true, code: 0, output: "Usage: claude [options] [prompt]\n  James  a hero" })
          : jsonResponse({ success: true, sessionId: SID, online: true }),
      );
      const { container } = await mount();
      const helpButton = [...container.querySelectorAll("button")].find((b) => b.textContent === "Show help") as HTMLButtonElement;
      expect(helpButton).toBeDefined();
      await act(() => { helpButton.click(); });
      await waitFor(() => expect(container.querySelector('[data-testid="agent-help"]')).not.toBeNull());
      expect(requestedUrls).toContain("/my/api/agent/help");
      const pre = container.querySelector('[data-testid="agent-help"]') as HTMLElement;
      expect(pre.textContent).toContain("Usage: claude [options] [prompt]");
      expect(pre.textContent).toContain("James");
      expect(container.querySelector("h2")?.textContent).toBe("claude --help");
      await typeInto(field(container, "agent-bin"), "/usr/bin/other");
      expect(container.querySelector("h2")?.textContent).toBe("claude --help");
    });
    fresh();
    await named("shows the help error and disables help while the bin is invalid", async () => {
      installFetch(() => jsonResponse({ success: false, error: "spawn claude ENOENT" }, 500));
      const { container } = await mount();
      const helpButton = () => [...container.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Show")) as HTMLButtonElement;
      await act(() => { helpButton().click(); });
      await waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
      expect(container.textContent).toContain("spawn claude ENOENT");
      await typeInto(field(container, "agent-bin"), "claude --bad");
      expect(helpButton().disabled).toBe(true);
    });
  });

  it("the PO button fills the name on a click only, and is off without a PO name", async () => {
    await named("fills the session name with the PO name only when the PO button is clicked", async () => {
      const { container } = await mount({ poName: "po-use-code-cli" });
      const name = field(container, "session-name");
      const button = poButton(container);
      expect(button.textContent).toBe("PO");
      expect(button.getAttribute("aria-label")).toBe("Use the PO session name (po-use-code-cli)");
      expect(button.disabled).toBe(false);
      expect(name.value).toBe("");
      await act(() => { button.click(); });
      expect(name.value).toBe("po-use-code-cli");
      await typeInto(name, "po-use-code-cli edited");
      expect(name.value).toBe("po-use-code-cli edited");
    });
    fresh();
    await named("replaces a typed name on click, but never on its own", async () => {
      const { container } = await mount({ poName: "po-use-code-cli" });
      const name = field(container, "session-name");
      await typeInto(name, "my own name");
      expect(name.value).toBe("my own name");
      await act(() => { poButton(container).click(); });
      expect(name.value).toBe("po-use-code-cli");
    });
    fresh();
    await named("disables the PO button with a hint when no PO name is configured", async () => {
      const { container } = await mount();
      const button = poButton(container);
      expect(button.disabled).toBe(true);
      expect(button.getAttribute("title")).toBe("No PO name is configured for this project");
      await act(() => { button.click(); });
      expect(field(container, "session-name").value).toBe("");
    });
  });

  it("redirects to the picker when no project is given", async () => {
    const { container } = await mount({ project: undefined });
    expect(navigated).toBe("/my/projects?from=session-create");
    expect(container.textContent).toContain("Choose a project first");
    expect(field(container, "agent-bin")).toBeNull();
  });
});

describe("agent terminal preview while creating", () => {
  const NEW_JOB = "pty-1-777";

  // INFO: The first jobs request, the snapshot, returns only the old job; every later one also returns NEW_JOB.
  function installPreviewFetch(
    reopen: () => Response | Promise<Response>,
    inputs: unknown[],
    screen: () => Response = () => jsonResponse({ screen: "Do you trust this folder?", live: true }),
  ) {
    let jobLooks = 0;
    globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.startsWith("/my/api/session/jobs")) {
        jobLooks += 1;
        const jobs = jobLooks === 1 ? [{ jobId: "pty-1-1" }] : [{ jobId: NEW_JOB }, { jobId: "pty-1-1" }];
        return jsonResponse({ success: true, jobs });
      }
      if (url.startsWith("/my/api/pty/screen")) return screen();
      if (url.startsWith("/my/api/pty/input")) {
        inputs.push(JSON.parse(String(init?.body)));
        return jsonResponse({ success: true });
      }
      if (url.includes("/my/api/session/reopen")) {
        postedBodies.push(JSON.parse(String(init?.body)));
        return reopen();
      }
      return jsonResponse({ success: false }, 404);
    }) as unknown as typeof fetch;
  }

  const preview = (container: HTMLElement) => container.querySelector('[data-testid="create-preview"]');

  it("shows the new job's live screen while Create waits, and sends keys to that job", async () => {
    const inputs: unknown[] = [];
    installPreviewFetch(() => new Promise<Response>(() => {}), inputs);
    const { container } = await mount();
    expect(preview(container)).toBeNull();
    await act(() => { createButton(container).click(); });
    await waitFor(() => expect(container.querySelector('[data-testid="pty-screen"]')?.textContent).toBe("Do you trust this folder?"));
    expect(requestedUrls).toContain("/my/api/session/jobs?project=" + encodeURIComponent(PROJECT));
    expect(requestedUrls).toContain("/my/api/pty/screen?jobId=" + NEW_JOB);
    expect(container.querySelector('[data-testid="pty-screen-status"]')?.textContent).toBe("Live screen");
    // REASON: The agent may wait at a trust prompt, so the keystroke bar must work while the form is disabled.
    expect(field(container, "agent-bin").disabled).toBe(true);
    await act(() => { (container.querySelector("#pty-enter") as HTMLButtonElement).click(); });
    await waitFor(() => expect(inputs).toEqual([{ jobId: NEW_JOB, data: "\r" }]));
  });

  it("the preview never decides the create: it stays up until online, and may be missing", async () => {
    await named("keeps the screen up when the session started but is not online yet", async () => {
      installPreviewFetch(() => jsonResponse({ success: true, sessionId: SID, online: false }), []);
      const { container } = await mount();
      await act(() => { createButton(container).click(); });
      await waitFor(() => expect(container.textContent).toContain("Session started but not online yet."));
      await waitFor(() => expect(container.querySelector('[data-testid="pty-screen"]')).not.toBeNull());
      expect(navigated).toBeNull();
    });
    fresh();
    await named("skips the preview, never the create, when the jobs list cannot be read", async () => {
      installFetch((url) =>
        url.startsWith("/my/api/session/jobs") ? jsonResponse({ success: false }, 500) : jsonResponse({ success: true, sessionId: SID, online: true }),
      );
      const { container } = await mount();
      await act(() => { createButton(container).click(); });
      await waitFor(() => expect(navigated).toBe("/my/session/" + encodeURIComponent(SID)));
      expect(postedBodies.length).toBe(1);
      expect(preview(container)).toBeNull();
      expect(requestedUrls.filter((u) => u.startsWith("/my/api/session/jobs"))).toHaveLength(1);
    });
  });

  it("a late job answer from a failed create is not shown for the next create", async () => {
    const oldJobs = [{ jobId: "pty-1-1" }];
    const withFailedJob = [{ jobId: NEW_JOB }, ...oldJobs];
    let answerLastLook!: (response: Response) => void;
    let jobLooks = 0;
    let creates = 0;
    installFetch((url) => {
      if (url.startsWith("/my/api/session/jobs")) {
        jobLooks += 1;
        // INFO: Look 1 is the snapshot, look 2 is the first poll, and look 3 is the last look after the failed create.
        if (jobLooks === 3) return new Promise<Response>((resolve) => { answerLastLook = resolve; });
        return jsonResponse({ success: true, jobs: jobLooks < 3 ? oldJobs : withFailedJob });
      }
      if (url.includes("/my/api/session/reopen")) {
        creates += 1;
        return creates === 1 ? jsonResponse({ success: false, error: "boom" }, 500) : new Promise<Response>(() => {});
      }
      return jsonResponse({ screen: "failed agent", live: true });
    });
    const { container } = await mount();
    await act(() => { createButton(container).click(); });
    await waitFor(() => expect(container.textContent).toContain("boom"));
    await waitFor(() => expect(jobLooks).toBe(3));
    await act(() => { createButton(container).click(); });
    await waitFor(() => expect(creates).toBe(2));
    await act(async () => {
      answerLastLook(jsonResponse({ success: true, jobs: withFailedJob }));
      await Bun.sleep(20);
    });
    expect(preview(container)).toBeNull();
  });

  it("drops the keystroke bar when the job is gone or on its final screen", async () => {
    await named("says the screen is unavailable and drops the keystroke bar when the job is gone", async () => {
      installPreviewFetch(() => new Promise<Response>(() => {}), [], () => jsonResponse({ success: false }, 404));
      const { container } = await mount();
      await act(() => { createButton(container).click(); });
      await waitFor(() => expect(container.querySelector('[data-testid="create-preview-gone"]')).not.toBeNull());
      expect(container.querySelector("#pty-input")).toBeNull();
    });
    fresh();
    await named("drops the keystroke bar once the agent's final screen arrives", async () => {
      installPreviewFetch(() => new Promise<Response>(() => {}), [], () => jsonResponse({ screen: "bye", live: false }));
      const { container } = await mount();
      await act(() => { createButton(container).click(); });
      await waitFor(() => expect(container.querySelector('[data-testid="pty-screen-status"]')?.textContent).toBe("Final screen"));
      expect(container.querySelector("#pty-input")).toBeNull();
    });
  });
});
