import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendJournalEvents,
  compactJournal,
  flushPersistedUpdates,
  getPtyPerfStats,
  getStateDirForTests,
  journalEventsForUpdate,
  listJobs,
  migratePersistedJobsToJournalSync,
  readJournalRecords,
  readPersistedJobsForMigrationSync,
  registerJob,
  resetPtyPerfStats,
  setJournalSnapshotBytesForTests,
  setJournalUpdateCountForTests,
  setPtyJobPersistenceEnabled,
  setPtyPerfStatsEnabled,
  type PtyProc,
} from "../pty";

function fakeProc(pid: number, onExit: (resolve: (code: number) => void) => void): PtyProc {
  return {
    pid,
    exitCode: null,
    exited: new Promise<number>((resolve) => onExit(resolve)),
  } as unknown as PtyProc;
}

async function waitForPersistedExit(
  jobId: string,
  exitCode: number,
  opts: { inMemory?: boolean } = {},
): Promise<void> {
  for (let i = 0; i < 100; i++) {
    await flushPersistedUpdates();
    const record = opts.inMemory
      ? (await listJobs()).find((job) => job.jobId === jobId)
      : readJournalRecords().find((job) => job.jobId === jobId);
    if (record?.exitCode === exitCode) return;
    await Bun.sleep(5);
  }
  throw new Error(`Timed out waiting for ${jobId} exitCode=${exitCode}`);
}

describe("pty in-memory persistence (test-only bypass)", () => {
  let previous = true;

  beforeEach(() => {
    previous = setPtyJobPersistenceEnabled(false);
  });

  afterEach(() => {
    setPtyJobPersistenceEnabled(previous);
  });

  it("disabling persistence keeps jobs in memory until they exit", async () => {
    let resolveExited!: (code: number) => void;
    const proc = fakeProc(999999, (resolve) => { resolveExited = resolve; });
    const jobId = await registerJob(proc, "/tmp/log", { cwd: "/tmp", command: "echo hi", background: true });
    expect(jobId).toContain("pty-");
    expect((await listJobs()).map((job) => job.jobId)).toContain(jobId);

    resolveExited(0);
    await waitForPersistedExit(jobId, 0, { inMemory: true });
    const exitedJob = (await listJobs()).find((job) => job.jobId === jobId);
    expect(exitedJob?.exitCode).toBe(0);
  });

  it("re-enabling clears in-memory records", async () => {
    let resolveExited!: (code: number) => void;
    const proc = fakeProc(999998, (resolve) => { resolveExited = resolve; });
    const jobId = await registerJob(proc);
    resolveExited(0);

    setPtyJobPersistenceEnabled(true);
    expect((await listJobs()).map((job) => job.jobId)).not.toContain(jobId);
  });

  it("records the spawn mode in the job record", async () => {
    let resolveExited!: (code: number) => void;
    const proc = fakeProc(999997, (resolve) => { resolveExited = resolve; });
    const jobId = await registerJob(proc, undefined, { cwd: "/tmp", command: "true", spawnMode: "fast" });
    resolveExited(0);

    const job = (await listJobs()).find((item) => item.jobId === jobId);
    expect(job?.spawnMode).toBe("fast");
  });
});

describe("background job persistence", () => {
  const testHome = mkdtempSync(join(tmpdir(), "pty-persist-"));
  const originalHome = process.env.HOME;
  let previous = true;

  beforeAll(() => {
    previous = setPtyJobPersistenceEnabled(true);
    process.env.HOME = testHome;
  });

  afterAll(() => {
    setPtyJobPersistenceEnabled(previous);
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(testHome, { recursive: true, force: true });
  });

  it("persists the job before registerJob resolves", async () => {
    let resolveExited!: (code: number) => void;
    const proc = fakeProc(999996, (resolve) => { resolveExited = resolve; });
    const jobId = await registerJob(proc, "/tmp/background.log", {
      cwd: "/tmp",
      command: "top",
      background: true,
    });

    expect(readJournalRecords().map((record) => record.jobId)).toContain(jobId);
    resolveExited(0);
  });

  it("appends journal deltas without rewriting legacy JSON on every update", async () => {
    await listJobs();
    const previousCount = setJournalUpdateCountForTests(0);
    const legacyPath = join(testHome, ".use-code-cli", "pty-jobs.json");
    const journalPath = join(testHome, ".use-code-cli", "pty-jobs.journal.ndjson");
    for (const path of [legacyPath, journalPath]) {
      try { rmSync(path); } catch {}
    }
    let resolveExited!: (code: number) => void;
    const proc = fakeProc(999994, (resolve) => { resolveExited = resolve; });
    try {
      const jobId = await registerJob(proc, undefined, { cwd: "/tmp", command: "delta", background: true });
      expect(readJournalRecords().map((record) => record.jobId)).toContain(jobId);
      expect(existsSync(legacyPath)).toBe(false);
      resolveExited(0);
      await waitForPersistedExit(jobId, 0);
      expect(readJournalRecords().find((record) => record.jobId === jobId)?.exitCode).toBe(0);
      expect(existsSync(legacyPath)).toBe(false);
    } finally {
      setJournalUpdateCountForTests(previousCount);
    }
  });

  it("refreshes compact legacy JSON at a forced snapshot boundary", async () => {
    const previousCount = setJournalUpdateCountForTests(99);
    try {
      let resolveExited!: (code: number) => void;
      const proc = fakeProc(999993, (resolve) => { resolveExited = resolve; });
      const jobId = await registerJob(proc, undefined, { cwd: "/tmp", command: "snapshot", background: true });
      const raw = readFileSync(join(testHome, ".use-code-cli", "pty-jobs.json"), "utf8");
      expect(JSON.parse(raw).map((record: { jobId: string }) => record.jobId)).toContain(jobId);
      expect(raw).not.toContain("\n  ");
      resolveExited(0);
    } finally {
      setJournalUpdateCountForTests(previousCount);
    }
  });

  it("does not compact a small journal on an ordinary update", async () => {
    await listJobs();
    const previousCount = setJournalUpdateCountForTests(0);
    const legacyPath = join(testHome, ".use-code-cli", "pty-jobs.json");
    const journalPath = join(testHome, ".use-code-cli", "pty-jobs.journal.ndjson");
    for (const path of [legacyPath, journalPath]) {
      try { rmSync(path); } catch {}
    }
    try {
      let resolveExited!: (code: number) => void;
      const proc = fakeProc(999992, (resolve) => { resolveExited = resolve; });
      const jobId = await registerJob(proc, undefined, { cwd: "/tmp", command: "small", background: true });
      const lines = readFileSync(journalPath, "utf8").trim().split("\n");
      expect(lines.length).toBeGreaterThan(1);
      expect(existsSync(legacyPath)).toBe(false);
      resolveExited(0);
    } finally {
      setJournalUpdateCountForTests(previousCount);
    }
  });

  it("compacts an oversized journal and refreshes compatible legacy JSON", async () => {
    await listJobs();
    const previousCount = setJournalUpdateCountForTests(0);
    const previousSnapshotBytes = setJournalSnapshotBytesForTests(2048);
    const legacyPath = join(testHome, ".use-code-cli", "pty-jobs.json");
    const journalPath = join(testHome, ".use-code-cli", "pty-jobs.journal.ndjson");
    for (const path of [legacyPath, journalPath]) {
      try { rmSync(path); } catch {}
    }
    try {
      const largeRecord = { jobId: "large", pid: 999991, startedAt: 1, command: "x".repeat(4096) };
      appendJournalEvents([{ v: 1, at: 1, op: "upsert", record: largeRecord }]);
      let resolveExited!: (code: number) => void;
      const proc = fakeProc(999990, (resolve) => { resolveExited = resolve; });
      const jobId = await registerJob(proc, undefined, { cwd: "/tmp", command: "big", background: true });
      const lines = readFileSync(journalPath, "utf8").trim().split("\n");
      expect(lines.length).toBe(1);
      const event = JSON.parse(lines[0]!);
      expect(event.op).toBe("snapshot");
      const ids = event.records.map((record: { jobId: string }) => record.jobId);
      expect(ids).toContain(largeRecord.jobId);
      expect(ids).toContain(jobId);
      const rawLegacy = readFileSync(legacyPath, "utf8");
      expect(JSON.parse(rawLegacy).map((record: { jobId: string }) => record.jobId)).toContain(jobId);
      expect(rawLegacy).not.toContain("\n  ");
      resolveExited(0);
      await waitForPersistedExit(jobId, 0);
    } finally {
      setJournalSnapshotBytesForTests(previousSnapshotBytes);
      setJournalUpdateCountForTests(previousCount);
    }
  });

  it("does not recompact on the update immediately after a size compaction", async () => {
    await listJobs();
    const previousCount = setJournalUpdateCountForTests(0);
    const previousSnapshotBytes = setJournalSnapshotBytesForTests(2048);
    const legacyPath = join(testHome, ".use-code-cli", "pty-jobs.json");
    const journalPath = join(testHome, ".use-code-cli", "pty-jobs.journal.ndjson");
    for (const path of [legacyPath, journalPath]) {
      try { rmSync(path); } catch {}
    }
    let resolveExited!: (code: number) => void;
    const proc = fakeProc(999989, (resolve) => { resolveExited = resolve; });
    try {
      const largeRecord = { jobId: "large-cooldown", pid: 999988, startedAt: 1, command: "x".repeat(4096) };
      appendJournalEvents([{ v: 1, at: 1, op: "upsert", record: largeRecord }]);
      const jobId = await registerJob(proc, undefined, { cwd: "/tmp", command: "cooldown", background: true });
      expect(readFileSync(journalPath, "utf8").trim().split("\n")).toHaveLength(1);
      resolveExited(0);
      await waitForPersistedExit(jobId, 0);
      expect(readFileSync(journalPath, "utf8").trim().split("\n")).toHaveLength(2);
      await listJobs();
      expect(readFileSync(journalPath, "utf8").trim().split("\n")).toHaveLength(1);
    } finally {
      setJournalSnapshotBytesForTests(previousSnapshotBytes);
      setJournalUpdateCountForTests(previousCount);
    }
  });

  it("coalesces exits resolved in the same tick into one persistence flush", async () => {
    const previousPerf = setPtyPerfStatsEnabled(true);
    resetPtyPerfStats();
    try {
      let resolveExited1!: (code: number) => void;
      let resolveExited2!: (code: number) => void;
      const proc1 = fakeProc(999979, (resolve) => { resolveExited1 = resolve; });
      const proc2 = fakeProc(999978, (resolve) => { resolveExited2 = resolve; });
      await registerJob(proc1, undefined, { cwd: "/tmp", command: "exit-a", background: true });
      await registerJob(proc2, undefined, { cwd: "/tmp", command: "exit-b", background: true });
      resetPtyPerfStats();
      resolveExited1(0);
      resolveExited2(0);
      await flushPersistedUpdates();
      for (let i = 0; i < 100 && getPtyPerfStats().persistUpdates < 1; i++) {
        await Bun.sleep(5);
      }
      expect(getPtyPerfStats().persistUpdates).toBe(1);
    } finally {
      setPtyPerfStatsEnabled(previousPerf);
      resetPtyPerfStats();
    }
  });

  it("persists a single exit before its flush promise resolves", async () => {
    const previousPerf = setPtyPerfStatsEnabled(true);
    resetPtyPerfStats();
    try {
      let resolveExited!: (code: number) => void;
      const proc = fakeProc(999977, (resolve) => { resolveExited = resolve; });
      const jobId = await registerJob(proc, undefined, { cwd: "/tmp", command: "single-exit", background: true });
      resetPtyPerfStats();
      resolveExited(7);
      await waitForPersistedExit(jobId, 7);
      expect(readJournalRecords().find((record) => record.jobId === jobId)?.exitCode).toBe(7);
    } finally {
      setPtyPerfStatsEnabled(previousPerf);
      resetPtyPerfStats();
    }
  });

  it("creates the state directory through the lock path when it is missing", async () => {
    const stateDir = join(testHome, ".use-code-cli");
    rmSync(stateDir, { recursive: true, force: true });
    let resolveExited!: (code: number) => void;
    const proc = fakeProc(999976, (resolve) => { resolveExited = resolve; });
    const jobId = await registerJob(proc, undefined, { cwd: "/tmp", command: "mkdir-test", background: true });
    expect(existsSync(join(stateDir, "pty-jobs.journal.ndjson"))).toBe(true);
    resolveExited(0);
    await waitForPersistedExit(jobId, 0);
  });
});

describe("pty journal scaffolding", () => {
  const testHome = mkdtempSync(join(tmpdir(), "pty-journal-"));
  const originalHome = process.env.HOME;
  const journalPath = join(testHome, ".use-code-cli", "pty-jobs.journal.ndjson");

  beforeAll(() => {
    process.env.HOME = testHome;
  });

  afterAll(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(testHome, { recursive: true, force: true });
  });

  beforeEach(() => {
    mkdirSync(join(testHome, ".use-code-cli"), { recursive: true });
    try { rmSync(journalPath); } catch {}
  });

  function record(jobId: string, pid: number) {
    return { jobId, pid, startedAt: 1 };
  }

  it("returns an empty list when the journal does not exist", () => {
    expect(readJournalRecords()).toEqual([]);
  });

  it("replays upserts, deletes and re-upserts in last-upsert order", () => {
    const jobA = record("job-a", 101);
    const jobB = record("job-b", 102);
    appendJournalEvents([
      { v: 1, at: 1, op: "upsert", record: jobA },
      { v: 1, at: 2, op: "upsert", record: jobB },
      { v: 1, at: 3, op: "delete", jobId: "job-a" },
      { v: 1, at: 4, op: "upsert", record: jobA },
    ]);
    expect(readJournalRecords().map((job) => job.jobId)).toEqual(["job-b", "job-a"]);
  });

  it("ignores malformed lines and unknown versions or ops", () => {
    const jobA = record("job-a", 101);
    appendJournalEvents([{ v: 1, at: 1, op: "upsert", record: jobA }]);
    appendFileSync(journalPath, [
      "not json",
      JSON.stringify({ v: 2, at: 2, op: "upsert", record: record("bad-version", 1) }),
      JSON.stringify({ v: 1, at: 3, op: "noop" }),
      "",
    ].join("\n") + "\n");
    expect(readJournalRecords().map((job) => job.jobId)).toEqual(["job-a"]);
  });

  it("compacts to a single snapshot line and replays it", () => {
    appendJournalEvents([
      { v: 1, at: 1, op: "upsert", record: record("old", 1) },
      { v: 1, at: 2, op: "delete", jobId: "old" },
    ]);
    const records = [record("new-a", 10), record("new-b", 11)];
    compactJournal(records);
    const lines = readFileSync(journalPath, "utf8").trim().split("\n");
    expect(lines.length).toBe(1);
    expect(JSON.parse(lines[0]!)).toEqual({ v: 1, at: expect.any(Number), op: "snapshot", records });
    expect(readJournalRecords().map((job) => job.jobId)).toEqual(["new-a", "new-b"]);
  });

  it("compaction leaves no temp file and replays to the same records", () => {
    appendJournalEvents([
      { v: 1, at: 1, op: "upsert", record: record("job-a", 1) },
      { v: 1, at: 2, op: "upsert", record: record("job-b", 2) },
    ]);
    const before = readJournalRecords();
    compactJournal(before);
    expect(readJournalRecords()).toEqual(before);
    const stateDir = join(testHome, ".use-code-cli");
    expect(readdirSync(stateDir).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("a failed compaction leaves the previous journal intact", () => {
    appendJournalEvents([{ v: 1, at: 1, op: "upsert", record: record("job-a", 1) }]);
    const previous = readFileSync(journalPath, "utf8");
    const stateDir = join(testHome, ".use-code-cli");
    // A read-only state dir makes creating the temp file fail.
    chmodSync(stateDir, 0o500);
    try {
      expect(() => compactJournal([record("job-b", 2)])).toThrow();
    } finally {
      chmodSync(stateDir, 0o700);
    }
    expect(readFileSync(journalPath, "utf8")).toBe(previous);
    expect(readdirSync(stateDir).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("writes compact single-line JSON events", () => {
    const jobA = record("job-a", 101);
    appendJournalEvents([{ v: 1, at: 5, op: "upsert", record: jobA }]);
    const raw = readFileSync(journalPath, "utf8");
    expect(raw).toBe(`${JSON.stringify({ v: 1, at: 5, op: "upsert", record: jobA })}\n`);
    expect(raw).not.toContain("\n  ");
  });
});

describe("HOME-sensitive state path cache", () => {
  const homeA = mkdtempSync(join(tmpdir(), "pty-home-cache-a-"));
  const homeB = mkdtempSync(join(tmpdir(), "pty-home-cache-b-"));
  const originalHome = process.env.HOME;
  let previousPersistence = true;

  beforeAll(() => {
    previousPersistence = setPtyJobPersistenceEnabled(true);
  });

  afterAll(() => {
    setPtyJobPersistenceEnabled(previousPersistence);
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(homeA, { recursive: true, force: true });
    rmSync(homeB, { recursive: true, force: true });
  });

  it("recomputes paths when HOME changes and reuses the cached path when switching back", () => {
    process.env.HOME = homeA;
    const dirA = getStateDirForTests();
    expect(dirA).toBe(join(homeA, ".use-code-cli"));

    process.env.HOME = homeB;
    const dirB = getStateDirForTests();
    expect(dirB).toBe(join(homeB, ".use-code-cli"));
    expect(dirB).not.toBe(dirA);

    process.env.HOME = homeA;
    expect(getStateDirForTests()).toBe(dirA);
  });

  it("persists journal files under the current HOME after switching", async () => {
    process.env.HOME = homeB;
    let resolveExited!: (code: number) => void;
    const proc = fakeProc(999975, (resolve) => { resolveExited = resolve; });
    const jobId = await registerJob(proc, undefined, { cwd: "/tmp", command: "home-switch", background: true });
    const journalPath = join(getStateDirForTests(), "pty-jobs.journal.ndjson");
    expect(existsSync(journalPath)).toBe(true);
    expect(readJournalRecords().map((record) => record.jobId)).toContain(jobId);
    resolveExited(0);
    await waitForPersistedExit(jobId, 0);
  });
});

describe("journalEventsForUpdate", () => {
  it("emits no events for a no-op update", () => {
    const records = [{ jobId: "job-a", pid: 101, startedAt: 1 }];
    expect(journalEventsForUpdate(records, records, 42)).toEqual([]);
  });

  it("emits no upsert for an unchanged record in a new array", () => {
    const before = [{ jobId: "job-a", pid: 101, startedAt: 1 }];
    const after = [{ jobId: "job-a", pid: 101, startedAt: 1 }];
    expect(journalEventsForUpdate(before, after, 42)).toEqual([]);
  });

  it("emits one upsert for a new record", () => {
    const added = { jobId: "job-a", pid: 101, startedAt: 1 };
    expect(journalEventsForUpdate([], [added], 42)).toEqual([
      { v: 1, at: 42, op: "upsert", record: added },
    ]);
  });

  it("emits one delete for a removed record", () => {
    const before = [{ jobId: "job-a", pid: 101, startedAt: 1 }];
    expect(journalEventsForUpdate(before, [], 42)).toEqual([
      { v: 1, at: 42, op: "delete", jobId: "job-a" },
    ]);
  });

  it("emits one upsert for a changed record", () => {
    const before = [{ jobId: "job-a", pid: 101, startedAt: 1 }];
    const after = [{ jobId: "job-a", pid: 102, startedAt: 1 }];
    expect(journalEventsForUpdate(before, after, 42)).toEqual([
      { v: 1, at: 42, op: "upsert", record: after[0]! },
    ]);
  });

  it("ignores field-order-only differences", () => {
    const before = [{ jobId: "job-a", pid: 101, startedAt: 1 }];
    const after = [{ startedAt: 1, pid: 101, jobId: "job-a" }];
    expect(journalEventsForUpdate(before, after, 42)).toEqual([]);
  });

  it("emits deletes in before order then upserts in after order", () => {
    const a = { jobId: "a", pid: 1, startedAt: 1 };
    const b = { jobId: "b", pid: 2, startedAt: 1 };
    const c = { jobId: "c", pid: 3, startedAt: 1 };
    const d = { jobId: "d", pid: 4, startedAt: 1 };
    const before = [a, b, c];
    const after = [c, { ...a, pid: 11 }, d];
    const ops = journalEventsForUpdate(before, after, 7).map((event) => {
      if (event.op === "delete") return `delete:${event.jobId}`;
      if (event.op === "upsert") return `upsert:${event.record.jobId}`;
      return "snapshot";
    });
    expect(ops).toEqual(["delete:b", "upsert:a", "upsert:d"]);
  });
});

describe("journal migration helpers", () => {
  const testHome = mkdtempSync(join(tmpdir(), "pty-migrate-"));
  const statePath = join(testHome, ".use-code-cli");
  const legacyPath = join(statePath, "pty-jobs.json");
  const journalPath = join(statePath, "pty-jobs.journal.ndjson");
  const legacyRecords = [{ jobId: "legacy", pid: 111, startedAt: 1 }];

  afterAll(() => {
    rmSync(testHome, { recursive: true, force: true });
  });

  beforeEach(() => {
    for (const path of [legacyPath, journalPath]) {
      try { rmSync(path); } catch {}
    }
  });

  // Other test files also read process.env.HOME, so keep the override inside
  // the synchronous test body rather than beforeAll/afterAll.
  function withTempHome<T>(fn: () => T): T {
    const originalHome = process.env.HOME;
    process.env.HOME = testHome;
    mkdirSync(statePath, { recursive: true });
    try { return fn(); } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
    }
  }

  function writeLegacy(records: unknown[]): void {
    writeFileSync(legacyPath, JSON.stringify(records));
  }

  it("reads legacy JSON when no journal exists", () => {
    withTempHome(() => {
      writeLegacy(legacyRecords);
      expect(readPersistedJobsForMigrationSync()).toEqual(legacyRecords);
    });
  });

  it("seeds one snapshot event when migrating legacy JSON", () => {
    withTempHome(() => {
      writeLegacy(legacyRecords);
      expect(migratePersistedJobsToJournalSync()).toEqual(legacyRecords);
      const lines = readFileSync(journalPath, "utf8").trim().split("\n");
      expect(lines.length).toBe(1);
      expect(JSON.parse(lines[0]!)).toEqual({
        v: 1,
        at: expect.any(Number),
        op: "snapshot",
        records: legacyRecords,
      });
    });
  });

  it("prefers an existing journal over stale legacy JSON", () => {
    withTempHome(() => {
      writeLegacy(legacyRecords);
      const journalRecord = { jobId: "journal", pid: 222, startedAt: 2 };
      appendJournalEvents([{ v: 1, at: 1, op: "upsert", record: journalRecord }]);
      expect(readPersistedJobsForMigrationSync()).toEqual([journalRecord]);
    });
  });

  it("does not fall back to JSON for a malformed journal", () => {
    withTempHome(() => {
      writeLegacy(legacyRecords);
      writeFileSync(journalPath, "not json\n");
      expect(readPersistedJobsForMigrationSync()).toEqual([]);
    });
  });

  it("migration is idempotent when a journal already exists", () => {
    withTempHome(() => {
      writeLegacy(legacyRecords);
      const first = migratePersistedJobsToJournalSync();
      const raw = readFileSync(journalPath, "utf8");
      expect(migratePersistedJobsToJournalSync()).toEqual(first);
      expect(readFileSync(journalPath, "utf8")).toBe(raw);
    });
  });
});
