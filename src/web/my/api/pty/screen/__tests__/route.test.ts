import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { bunMockModule } from "modality-bun-kit";

let job: { proc: { exitCode: number | null; signalCode?: string | null } } | undefined;
let screen: string | null = null;
let finalScreen: string | null = null;
let screenError: unknown = null;
let screenCalls: Array<{ full?: boolean } | undefined> = [];

const resetPty = await bunMockModule(
  new URL("../../../../../../lib/pty", import.meta.url).pathname,
  () => ({
    getJob: () => job,
    getScreenAsync: async (_jobId: string, _timeoutMs?: number, opts?: { full?: boolean }) => {
      screenCalls.push(opts);
      if (screenError) throw screenError;
      return screen;
    },
    getFinalScreen: () => finalScreen,
  }),
);

const { GET } = await import("../route");

afterAll(() => {
  resetPty();
});

beforeEach(() => {
  job = undefined;
  screen = null;
  finalScreen = null;
  screenError = null;
  screenCalls = [];
});

function request(jobId?: string): Request {
  const query = jobId === undefined ? "" : `?jobId=${encodeURIComponent(jobId)}`;
  return new Request(`http://localhost/my/api/pty/screen${query}`);
}

describe("GET /my/api/pty/screen", () => {
  it("rejects a missing jobId with 400", async () => {
    const res = await GET(request());
    expect(res.status).toBe(400);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toContain("jobId");
  });

  it("returns 404 when the job, screen buffer, and retained frame are all gone", async () => {
    const missingJob = await GET(request("pty-999999-0"));
    expect(missingJob.status).toBe(404);
    expect((await missingJob.json()).success).toBe(false);

    job = { proc: { exitCode: null } };
    const missingScreen = await GET(request("pty-1-1"));
    expect(missingScreen.status).toBe(404);
    expect((await missingScreen.json()).success).toBe(false);
  });

  it("passes the rendered frame through with a live flag", async () => {
    job = { proc: { exitCode: null } };
    screen = "line one\nline two";
    const live = await GET(request("pty-1-1"));
    expect(live.status).toBe(200);
    expect(live.headers.get("Cache-Control")).toBe("no-store");
    expect(await live.json()).toEqual({
      success: true,
      screen: "line one\nline two",
      live: true,
    });
    expect(screenCalls.at(-1)).toEqual({ full: false });

    job = { proc: { exitCode: 0 } };
    screen = "final frame";
    const exited = await GET(request("pty-1-1"));
    expect(exited.status).toBe(200);
    expect(await exited.json()).toEqual({
      success: true,
      screen: "final frame",
      live: false,
    });
    expect(screenCalls.at(-1)).toEqual({ full: true });
  });

  it("treats a signal-killed job as exited", async () => {
    // Bun reports a signal death with exitCode null and signalCode set.
    job = { proc: { exitCode: null, signalCode: "SIGTERM" } };
    screen = "killed frame";
    const res = await GET(request("pty-4-4"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      screen: "killed frame",
      live: false,
    });
    expect(screenCalls.at(-1)).toEqual({ full: true });
  });

  it("serves the retained final frame after the job leaves the registry", async () => {
    finalScreen = "last words";
    const res = await GET(request("pty-2-2"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({
      success: true,
      screen: "last words",
      live: false,
    });
  });

  it("returns a generic 500 without leaking the internal error", async () => {
    job = { proc: { exitCode: null } };
    screenError = new Error("/srv/secret/path exploded");
    const originalError = console.error;
    console.error = () => {};
    try {
      const res = await GET(request("pty-3-3"));
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.error).toBe("failed to read screen");
      expect(body.error).not.toContain("secret");
    } finally {
      console.error = originalError;
    }
  });
});
