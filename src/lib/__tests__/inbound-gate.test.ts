import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatePaths, resolveInboundGate } from "../inbound-gate";
import { named } from "./named-cases";

const dirs: string[] = [];

async function makeLayout(): Promise<{ home: string; cwd: string; managedDir: string; claudeDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "inbound-gate-"));
  dirs.push(root);
  const home = join(root, "home");
  const cwd = join(root, "repo");
  const managedDir = join(root, "managed");
  const claudeDir = join(home, ".claude");
  await mkdir(claudeDir, { recursive: true });
  await mkdir(join(cwd, ".claude"), { recursive: true });
  await mkdir(managedDir, { recursive: true });
  return { home, cwd, managedDir, claudeDir };
}

type Layout = Awaited<ReturnType<typeof makeLayout>>;

async function writeSetting(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify({ crossSessionInbound: value }), "utf8");
}

function opts(layout: Layout) {
  return {
    home: layout.home,
    cwd: layout.cwd,
    managedDir: layout.managedDir,
    claudeDir: layout.claudeDir,
    platform: "linux" as const,
  };
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("resolveInboundGate", () => {
  it("is the user's setting, or unset", async () => {
    await named("reports unset when no source defines the key", async () => {
      const layout = await makeLayout();
      const gate = await resolveInboundGate(opts(layout));
      expect(gate.value).toBeNull();
      expect(gate.decidedBy).toBeNull();
      expect(gate.sources.every((s) => !s.present)).toBe(true);
    });
    await named("uses the user setting when it alone is present", async () => {
      const layout = await makeLayout();
      await writeSetting(join(layout.claudeDir, "settings.json"), "accept");
      const gate = await resolveInboundGate(opts(layout));
      expect(gate.value).toBe("accept");
      expect(gate.decidedBy).toBe("user");
    });
  });

  it("a repository can tighten the setting, never loosen it", async () => {
    await named("lets a repository setting tighten the user value", async () => {
      const layout = await makeLayout();
      await writeSetting(join(layout.claudeDir, "settings.json"), "accept");
      await writeSetting(join(layout.cwd, ".claude", "settings.json"), "hold");
      const gate = await resolveInboundGate(opts(layout));
      expect(gate.value).toBe("hold");
      expect(gate.decidedBy).toBe("project");
      expect(gate.notes.join("\n")).toContain("tightens");
    });
    await named("never lets a repository accept loosen a managed refuse", async () => {
      const layout = await makeLayout();
      await writeSetting(join(layout.managedDir, "managed-settings.json"), "refuse");
      await writeSetting(join(layout.claudeDir, "settings.json"), "accept");
      await writeSetting(join(layout.cwd, ".claude", "settings.json"), "accept");
      const gate = await resolveInboundGate(opts(layout));
      expect(gate.value).toBe("refuse");
      expect(gate.decidedBy).toBe("policy");
    });
    await named("never lets an accepting repository loosen a user refuse", async () => {
      const layout = await makeLayout();
      await writeSetting(join(layout.claudeDir, "settings.json"), "refuse");
      await writeSetting(join(layout.cwd, ".claude", "settings.json"), "accept");
      const gate = await resolveInboundGate(opts(layout));
      expect(gate.value).toBe("refuse");
      expect(gate.decidedBy).toBe("user");
    });
    await named("attributes an equal non-accept repo value to the repository", async () => {
      const layout = await makeLayout();
      await writeSetting(join(layout.cwd, ".claude", "settings.local.json"), "hold");
      await writeSetting(join(layout.cwd, ".claude", "settings.json"), "hold");
      const gate = await resolveInboundGate(opts(layout));
      expect(gate.value).toBe("hold");
      expect(gate.decidedBy).toBe("project");
    });
  });

  it("an invalid or unreadable setting fails closed", async () => {
    await named("fails closed to hold on an invalid non-managed value", async () => {
      const layout = await makeLayout();
      await writeSetting(join(layout.claudeDir, "settings.json"), "accept");
      await writeSetting(join(layout.cwd, ".claude", "settings.json"), "sometimes");
      const gate = await resolveInboundGate(opts(layout));
      expect(gate.value).toBe("hold");
      expect(gate.decidedBy).toBe("invalid");
    });
    await named("treats an invalid managed value as refuse", async () => {
      const layout = await makeLayout();
      await writeSetting(join(layout.managedDir, "managed-settings.json"), "sometimes");
      const gate = await resolveInboundGate(opts(layout));
      expect(gate.value).toBe("refuse");
      expect(gate.decidedBy).toBe("policy");
    });
    await named("fails closed to hold when a settings file is unreadable", async () => {
      const layout = await makeLayout();
      await writeFile(join(layout.claudeDir, "settings.json"), "{ not json", "utf8");
      const gate = await resolveInboundGate(opts(layout));
      expect(gate.value).toBe("hold");
      expect(gate.decidedBy).toBe("invalid");
    });
  });

  it("reads the --settings flag file between managed and user", async () => {
    const layout = await makeLayout();
    const flag = join(layout.home, "flag-settings.json");
    await writeSetting(flag, "refuse");
    await writeSetting(join(layout.claudeDir, "settings.json"), "accept");
    const gate = await resolveInboundGate({ ...opts(layout), flag });
    expect(gate.value).toBe("refuse");
    expect(gate.decidedBy).toBe("flag");
    expect(gate.notes.join("\n")).not.toContain("not visible");
  });

  it("derives the platform managed path", () => {
    expect(gatePaths({ home: "/h", cwd: "/r", platform: "darwin" }).policy)
      .toBe("/Library/Application Support/ClaudeCode/managed-settings.json");
    expect(gatePaths({ home: "/h", cwd: "/r", platform: "linux" }).policy)
      .toBe("/etc/claude-code/managed-settings.json");
  });
});
