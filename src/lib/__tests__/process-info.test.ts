import { describe, expect, it } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childPids, isProcessStopped, ownPids, parentPid, processArgs, processFacts, stdoutFile } from "../process-info";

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

describe.skipIf(!supported)("a child process", () => {
  it("is listed, with its arguments and the file it writes to; nothing is known once it is gone", async () => {
    const file = join(realpathSync(mkdtempSync(join(tmpdir(), "process-info-"))), "out é.txt");
    const args = ["/bin/sleep", "30.5"];
    const before = Date.now();
    const [toFile, toPipe] = [Bun.file(file), "pipe" as const].map((stdout) => Bun.spawn(args, { stdout })) as [Bun.Subprocess, Bun.Subprocess];
    try {
      expect(childPids(process.pid)).toEqual(expect.arrayContaining([toFile.pid, toPipe.pid]));
      expect([processArgs(toFile.pid), stdoutFile(toFile.pid), stdoutFile(toPipe.pid)]).toEqual([args, file, undefined]);
      expect(ownPids()).toEqual(expect.arrayContaining([process.pid, toFile.pid]));
      const facts = processFacts(toFile.pid)!;
      expect([facts.ppid, facts.sid, processFacts(toFile.pid)]).toEqual([process.pid, processFacts(process.pid)!.sid, facts]);
      expect(facts.start).not.toBe(processFacts(process.pid)!.start);
      if (process.platform === "darwin") expect(Math.abs(Number(facts.start) / 1000 - before)).toBeLessThan(2_000);
    } finally {
      toFile.kill(9);
      toPipe.kill(9);
    }
    await toFile.exited;
    expect(childPids(process.pid)).not.toContain(toFile.pid);
    expect([processArgs(toFile.pid), stdoutFile(toFile.pid), processFacts(toFile.pid), childPids(2 ** 31 - 1)]).toEqual([undefined, undefined, undefined, []]);
  });
});
