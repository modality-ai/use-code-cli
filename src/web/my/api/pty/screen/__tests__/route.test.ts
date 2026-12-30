import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { bunMockModule } from "modality-bun-kit";
import { named } from "../../../../../../lib/__tests__/named-cases";

let job: { proc: { exitCode: number | null; signalCode?: string | null } } | undefined;
let screen: string | null = null;
let finalScreen: string | null = null;
let screenError: unknown = null;
let screenCalls: Array<{ full?: boolean } | undefined> = [];
let target: { pid: number; controlPath: string; reachable: boolean; logPath?: string } | undefined;
let remoteScreen: string | null = null;
let remoteScreenCalls: string[] = [];
let sidecar: { screen: string; at: number; exitCode?: number | null } | null = null;
let sidecarCalls: string[] = [];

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
    getControlTarget: async () => target,
    readJobScreen: async (controlPath: string) => {
      remoteScreenCalls.push(controlPath);
      return remoteScreen;
    },
  }),
);

const resetFinalFrame = await bunMockModule(
  new URL("../../../../../../lib/pty-final-frame", import.meta.url).pathname,
  () => ({
    readFinalScreenSidecar: (logPath: string) => {
      sidecarCalls.push(logPath);
      return sidecar;
    },
  }),
);

const { GET } = await import("../route");

afterAll(() => {
  resetFinalFrame();
  resetPty();
});

const reset = () => {
  job = undefined;
  screen = null;
  finalScreen = null;
  screenError = null;
  screenCalls = [];
  target = undefined;
  remoteScreen = null;
  remoteScreenCalls = [];
  sidecar = null;
  sidecarCalls = [];
};
beforeEach(reset);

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

  it("is 404 when no owner, buffer, retained frame or sidecar has a screen", async () => {
    await named("returns 404 when the job, screen buffer, and retained frame are all gone", async () => {
      const missingJob = await GET(request("pty-999999-0"));
      expect(missingJob.status).toBe(404);
      expect((await missingJob.json()).success).toBe(false);

      job = { proc: { exitCode: null } };
      const missingScreen = await GET(request("pty-1-1"));
      expect(missingScreen.status).toBe(404);
      expect((await missingScreen.json()).success).toBe(false);
    });
    reset();
    await named("returns 404 when neither the owner nor the sidecar has a frame", async () => {
      target = { pid: 42, controlPath: "/tmp/pty-control/pty-9-42.sock", reachable: false, logPath: "/tmp/pty-9.log" };
      remoteScreen = null;
      sidecar = null;
      const res = await GET(request("pty-9-42"));
      expect(res.status).toBe(404);
      expect((await res.json()).success).toBe(false);
    });
  });

  it("passes the rendered frame through, live until the job exits or is killed", async () => {
    await named("passes the rendered frame through with a live flag", async () => {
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
    reset();
    await named("treats a signal-killed job as exited", async () => {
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
  });

  it("serves the last frame after the job is gone: the retained one, or the pty-host's sidecar", async () => {
    await named("serves the retained final frame after the job leaves the registry", async () => {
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
    reset();
    await named("falls back to the pty-host final-frame sidecar once the owner has exited", async () => {
      // The socket is gone (owner exited) but the journal record remains.
      target = { pid: 42, controlPath: "/tmp/pty-control/pty-9-42.sock", reachable: false, logPath: "/tmp/pty-9.log" };
      remoteScreen = null;
      sidecar = { screen: "sidecar frame", at: Date.now(), exitCode: 0 };
      const res = await GET(request("pty-9-42"));
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(await res.json()).toEqual({ success: true, screen: "sidecar frame", live: false });
      expect(sidecarCalls).toEqual(["/tmp/pty-9.log"]);
    });
  });

  it("reads a job owned by a detached host over its control socket, live only while it answers", async () => {
    await named("reads a job owned by a detached host over its control socket", async () => {
      // No local job: the owner is a pty-host process.
      target = { pid: 42, controlPath: "/tmp/pty-control/pty-9-42.sock", reachable: true, logPath: "/tmp/pty-9.log" };
      remoteScreen = "host-owned frame";
      const res = await GET(request("pty-9-42"));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        success: true,
        screen: "host-owned frame",
        live: true,
      });
      expect(remoteScreenCalls).toEqual(["/tmp/pty-control/pty-9-42.sock"]);
      expect(screenCalls).toHaveLength(0);
    });
    reset();
    await named("marks a finished host-owned job as not live", async () => {
      target = { pid: 42, controlPath: "/tmp/pty-control/pty-9-42.sock", reachable: false, logPath: "/tmp/pty-9.log" };
      remoteScreen = "final host frame";
      const res = await GET(request("pty-9-42"));
      expect(await res.json()).toEqual({ success: true, screen: "final host frame", live: false });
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
