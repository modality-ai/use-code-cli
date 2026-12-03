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
    try {
      // Give the child a moment to exec into `sleep`.
      await Bun.sleep(100);
      expect(isProcessStopped(child.pid)).toBe(false);

      process.kill(child.pid, "SIGSTOP");
      await Bun.sleep(150);
      expect(isProcessStopped(child.pid)).toBe(true);

      process.kill(child.pid, "SIGCONT");
      await Bun.sleep(150);
      expect(isProcessStopped(child.pid)).toBe(false);
    } finally {
      // SIGKILL also reaps a child left frozen between SIGSTOP and SIGCONT.
      child.kill("SIGKILL");
    }
  }, 5000);
});
