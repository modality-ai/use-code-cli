import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { forgetProjectConfig } from "../claude-config";
import { scopedEnv } from "../testing/scoped-env";

const testEnv = scopedEnv();

const dirs: string[] = [];
const originalEnv = {
  HOME: process.env.HOME,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  CLAUDE_CODE_CUSTOM_OAUTH_URL: process.env.CLAUDE_CODE_CUSTOM_OAUTH_URL,
  USER_TYPE: process.env.USER_TYPE,
  USE_LOCAL_OAUTH: process.env.USE_LOCAL_OAUTH,
  USE_STAGING_OAUTH: process.env.USE_STAGING_OAUTH,
};

async function makeHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "claude-config-"));
  dirs.push(home);
  testEnv.set("HOME", home);
  testEnv.unset("CLAUDE_CONFIG_DIR");
  testEnv.unset("CLAUDE_CODE_CUSTOM_OAUTH_URL");
  testEnv.unset("USER_TYPE");
  testEnv.unset("USE_LOCAL_OAUTH");
  testEnv.unset("USE_STAGING_OAUTH");
  return home;
}

async function writeConfig(home: string, data: unknown, name = ".claude.json"): Promise<string> {
  const path = join(home, name);
  await writeFile(path, JSON.stringify(data, null, 2), "utf8");
  return path;
}

async function readConfig(path: string): Promise<any> {
  return JSON.parse(await readFile(path, "utf8"));
}

async function makeRepo(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "claude-config-repo-"));
  dirs.push(repo);
  await mkdir(join(repo, ".git"));
  // forgetProjectConfig reports canonical (symlink-resolved) paths; on macOS
  // /var points at /private/var, so compare against the real path.
  return realpathSync(repo);
}

beforeEach(async () => {
  await makeHome();
});

afterEach(async () => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) testEnv.unset(key);
    else testEnv.set(key, value);
  }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("forgetProjectConfig", () => {
  it("returns early when there is no config file", async () => {
    const repo = await makeRepo();
    const result = await forgetProjectConfig(repo);
    expect(result).toMatchObject({
      configPath: join(process.env.HOME!, ".claude.json"),
      key: repo,
      removed: [],
      expiredAncestors: [],
      dryRun: false,
    });
  });

  it("removes the entry for a git root and reports the key", async () => {
    const repo = await makeRepo();
    const nested = join(repo, "packages", "app");
    await mkdir(nested, { recursive: true });
    const path = await writeConfig(process.env.HOME!, {
      projects: {
        [repo]: { hasTrustDialogAccepted: true, allowedTools: ["x"] },
        "/other/project": { hasTrustDialogAccepted: true },
      },
    });

    const result = await forgetProjectConfig(nested);
    expect(result.key).toBe(repo);
    expect(result.removed).toEqual([repo]);

    const config = await readConfig(path);
    expect(config.projects[repo]).toBeUndefined();
    expect(config.projects["/other/project"]).toEqual({ hasTrustDialogAccepted: true });
  });

  it("expires inherited trust on ancestors", async () => {
    const repo = await makeRepo();
    const parent = join(repo, "..");
    const path = await writeConfig(process.env.HOME!, {
      projects: {
        [repo]: { hasTrustDialogAccepted: true },
        [parent]: { hasTrustDialogAccepted: true },
        "/unrelated": { hasTrustDialogAccepted: true },
      },
    });

    const result = await forgetProjectConfig(repo);
    expect(result.expiredAncestors).toContain(parent);

    const config = await readConfig(path);
    expect(config.projects[parent].hasTrustDialogAccepted).toBe(false);
    expect(config.projects["/unrelated"].hasTrustDialogAccepted).toBe(true);
  });

  it("does not write on a dry run but still reports what would change", async () => {
    const repo = await makeRepo();
    const path = await writeConfig(process.env.HOME!, {
      projects: { [repo]: { hasTrustDialogAccepted: true } },
    });

    const result = await forgetProjectConfig(repo, { dryRun: true });
    expect(result.dryRun).toBe(true);
    expect(result.removed).toEqual([repo]);

    const config = await readConfig(path);
    expect(config.projects[repo]).toEqual({ hasTrustDialogAccepted: true });
  });

  it("backs up the config before rewriting and keeps the file mode", async () => {
    const repo = await makeRepo();
    const path = await writeConfig(process.env.HOME!, {
      projects: { [repo]: { hasTrustDialogAccepted: true } },
    });

    await chmod(path, 0o600); // the config holds account data: never widened
    await forgetProjectConfig(repo);

    const backups = await readdir(join(process.env.HOME!, ".claude", "backups"));
    expect(backups.length).toBe(1);
    expect(backups[0]).toStartWith(".claude.json.backup.");
    expect((await readConfig(path)).projects[repo]).toBeUndefined();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it("keeps only the newest five backups", async () => {
    const repo = await makeRepo();
    const backupDir = join(process.env.HOME!, ".claude", "backups");
    await mkdir(backupDir, { recursive: true });
    for (let i = 0; i < 5; i++) {
      await writeFile(join(backupDir, `.claude.json.backup.${i}`), "{}");
    }
    await writeConfig(process.env.HOME!, {
      projects: { [repo]: { hasTrustDialogAccepted: true } },
    });

    await forgetProjectConfig(repo);

    const backups = (await readdir(backupDir)).sort();
    expect(backups.length).toBe(5);
    expect(backups).not.toContain(".claude.json.backup.0");
  });

  it("honours CLAUDE_CONFIG_DIR and the custom-oauth suffix", async () => {
    const repo = await makeRepo();
    const configDir = await mkdtemp(join(tmpdir(), "claude-config-dir-"));
    dirs.push(configDir);
    testEnv.set("CLAUDE_CONFIG_DIR", configDir);
    testEnv.set("CLAUDE_CODE_CUSTOM_OAUTH_URL", "https://example.test");
    const path = await writeConfig(configDir, {
      projects: { [repo]: { hasTrustDialogAccepted: true } },
    }, ".claude-custom-oauth.json");

    const result = await forgetProjectConfig(repo);
    expect(result.configPath).toBe(path);
    expect((await readConfig(path)).projects[repo]).toBeUndefined();
  });

  it("is a no-op when the project has no entry", async () => {
    const repo = await makeRepo();
    const path = await writeConfig(process.env.HOME!, {
      projects: { "/elsewhere": { hasTrustDialogAccepted: true } },
    });

    const result = await forgetProjectConfig(repo);
    expect(result.removed).toEqual([]);
    expect(result.expiredAncestors).toEqual([]);
    expect((await readConfig(path)).projects["/elsewhere"]).toEqual({ hasTrustDialogAccepted: true });
  });
});
