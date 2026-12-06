import { describe, expect, it } from "bun:test";
import { isProcessStopped, parentPid } from "../process-info";

const supported = process.platform === "darwin" || process.platform === "linux";

describe.skipIf(!supported)("parentPid", () => {
  it("reads this process's parent pid without a subprocess", () => {
    expect(parentPid(process.pid)).toBe(process.ppid);
  });

  it("returns undefined for a pid that does not exist", () => {
    expect(parentPid(2 ** 31 - 1)).toBeUndefined();
  });
});

describe.skipIf(!supported)("isProcessStopped", () => {
  it("is false for a running process", () => {
    expect(isProcessStopped(process.pid)).toBe(false);
  });

  it("is false for a pid that does not exist", () => {
    expect(isProcessStopped(2 ** 31 - 1)).toBe(false);
  });

  it("detects SIGSTOP and clears on SIGCONT", async () => {
    const child = Bun.spawn(["sleep", "30"]);
    // Poll until a condition holds instead of sleeping fixed amounts: the
    // signal takes effect almost immediately, so this usually settles in a
    // few ms rather than the ~400ms of fixed waits it replaces.
    const waitFor = async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error("condition not met before timeout");
        await Bun.sleep(2);
      }
    };
    try {
      expect(isProcessStopped(child.pid)).toBe(false);

      process.kill(child.pid, "SIGSTOP");
      await waitFor(() => isProcessStopped(child.pid));

      process.kill(child.pid, "SIGCONT");
      await waitFor(() => !isProcessStopped(child.pid));
    } finally {
      // SIGKILL also reaps a child left frozen between SIGSTOP and SIGCONT.
      child.kill("SIGKILL");
    }
  }, 5000);
});
