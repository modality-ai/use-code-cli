import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { MAX_UPLOAD_BYTES } from "../../../config/constants";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { talkCommand } from "../talk";
import type { TalkDeps } from "../talk";
import { sendWithReply } from "../../../lib/reply-send";
import { sessionLabel as label } from "../../../lib/sessions";
import { named } from "../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

const cleanups: (() => void)[] = [];
let received = "";

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function normalizeStdin(text: string): string | undefined {
  const stripped = text.replace(/\r?\n$/, "");
  return stripped.trim() === "" ? undefined : stripped;
}

async function writeToSocket(path: string, payload: string): Promise<void> {
  received += payload;
  return Promise.resolve();
}

function setup() {
  const home = mkdtempSync(join(tmpdir(), "use-code-cli-"));
  const sessionsDir = join(home, ".claude", "sessions");
  mkdirSync(sessionsDir, { recursive: true });

  const socketPath = join(home, "s");
  received = "";
  const server = { stop() {} };

  const sessions: any[] = [];
  const replyLedger = new Map<string, any>();

  const deliverMock = async (session: any, body: string, msgId?: string) => {
    const id = msgId ?? randomUUID();
    const stripped = body.replace(/<\/?cross-session-message[^>]*>/g, "").trim();
    const msg = { msgV: 1, msg_id: id, type: "user", message: { role: "user", content: stripped }, priority: "next" };
    await writeToSocket(session.messagingSocketPath, JSON.stringify(msg) + "\n");
    return id;
  };

  const sendWithReplyFn = (args: any) =>
    sendWithReply({
      ...args,
      deps: {
        currentSession: async (sessionsArg: any[]) => (sessionsArg ?? []).find((s: any) => s.pid === process.pid),
        liveSessions: async () => sessions,
        deliver: deliverMock,
        findReply: async (inReplyTo: string, targetSessionId: string) =>
          replyLedger.get(`${targetSessionId}\u0000${inReplyTo}`),
        recordReply: async (record: any) => {
          replyLedger.set(`${record.targetSessionId}\u0000${record.inReplyTo}`, record);
        },
        label,
      },
    });

  let stdinValue: string | undefined;
  let ancestorSet = new Set<number>([process.pid]);

  const deps: TalkDeps = {
    liveSessions: async () => sessions,
    ancestorPids: () => ancestorSet,
    readStdinMessageOrUndefined: async () => stdinValue,
    sendWithReply: sendWithReplyFn,
    label,
    uploadsDir: () => join(home, "uploads"),
  };

  function addSession(
    name: string,
    { pid, socket = socketPath, status }: { pid?: number; socket?: string; status?: string } = {},
  ): void {
    const p = pid === undefined ? 1000 + sessions.length + 1 : pid;
    sessions.push({
      pid: p,
      sessionId: `session-${p}`,
      name,
      cwd: home,
      messagingSocketPath: socket,
      ...(status === undefined ? {} : { status }),
    });
  }

  async function run(...rest: any[]) {
    // parse trailing RunOptions
    const last = rest.at(-1);
    const options = typeof last === "object" && last !== null && !Array.isArray(last) && ("stdin" in last || "args" in last) ? (rest.pop() as any) : {};
    const argv = rest as string[];
    const opts = options ?? {};

    if (opts.stdin !== undefined) {
      stdinValue = normalizeStdin(opts.stdin);
    } else {
      stdinValue = undefined;
    }

    // Handle --- separator like preprocessTalkArgv
    const sepIndex = argv.indexOf("---", 1);
    let talkArgs: any = {};
    if (sepIndex !== -1) {
      const before = argv.slice(0, sepIndex);
      const tokens = argv.slice(sepIndex + 1);
      let message: string | undefined;
      if (tokens.length === 0) {
        // read from stdin
        const stdin = opts.stdin !== undefined ? opts.stdin : undefined;
        const stripped = stdin !== undefined ? stdin.replace(/\r?\n$/, "") : undefined;
        if (stripped === undefined || stripped.trim() === "") {
          // error
          return { code: 1, out: "", err: "Message required after ---", received: () => received };
        }
        message = stripped;
      } else {
        message = tokens.join(" ");
      }
      if (message!.trim() === "") {
        return { code: 1, out: "", err: "Message required after ---: nothing was supplied.", received: () => received };
      }
      // parse flags from before
      const flags = parseFlags(before);
      const positionals = before.filter((t) => !t.startsWith("--"));
      talkArgs = {
        ...flags,
        ...(positionals[0] !== undefined ? { target: positionals[0] } : {}),
        message,
      };
    } else {
      const flags = parseFlags(argv);
      const positionals = argv.filter((t) => !t.startsWith("--") && !t.startsWith("--in-reply-to=") );
      // handle --in-reply-to value already consumed in parseFlags
      talkArgs = {
        ...flags,
        ...(positionals[0] !== undefined ? { target: positionals[0] } : {}),
        ...(positionals[1] !== undefined ? { message: positionals[1] } : {}),
      };
    }

    // wait socket drain helper
    const res = await talkCommand.create!(deps)(talkArgs);
    return { code: res.success ? 0 : 1, out: res.message, err: res.success ? "" : res.message, received: () => received };
  }

  cleanups.push(() => {
    server.stop();
    rmSync(home, { recursive: true, force: true });
  });

  return { addSession, run, home, socketPath, sessions, deps, received: () => received };
}

function parseFlags(tokens: string[]): Record<string, any> {
  const out: Record<string, any> = {};
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t === "--one-way") out["one-way"] = true;
    else if (t === "--force") out.force = true;
    else if (t === "--self") out.self = true;
    else if (t === "--in-reply-to") { out["in-reply-to"] = tokens[++i]; }
    else if (t.startsWith("--in-reply-to=")) { out["in-reply-to"] = t.slice("--in-reply-to=".length); }
    else if (t === "--filter-name") { out["filter-name"] = tokens[++i]; }
    else if (t === "--filter-status") { out["filter-status"] = tokens[++i]; }
    else if (t === "--filter-hero") { out["filter-hero"] = tokens[++i]; }
  }
  return out;
}

function lastContent(raw: string): string {
  const line = raw.split("\n").filter(Boolean).at(-1) ?? "";
  try {
    return (JSON.parse(line) as { message?: { content?: string } }).message?.content ?? "";
  } catch {
    return "";
  }
}

describe("talk", () => {
  it("a named target that matches several live sessions is refused and sends nothing", async () => {
    const h = setup();
    h.addSession("po", { pid: 1001 });
    h.addSession("po", { pid: 1002 });

    const res = await h.run("po", "hi");

    expect(res.code).toBe(1);
    for (const shown of ["po", "1001", "1002"]) expect(res.err).toContain(shown);
    expect(res.received()).toBe("");
  });
  it("sends to the only active session when the target is omitted", async () => {
    const h = setup();
    h.addSession("worker");

    const res = await h.run("hello worker");

    expect(res.code).toBe(0);
    expect(res.received()).toContain("hello worker");
  });
  it("never auto-picks the session that launched the CLI", async () => {
    const h = setup();
    h.addSession("caller", { pid: process.pid });
    h.addSession("worker");

    const res = await h.run("hi");

    expect(res.code).toBe(0);
    expect(res.received()).toContain("hi");
    expect(res.out).toContain("worker");
    expect(res.out).not.toContain("caller");
  });
  it("appends a reply instruction naming the caller session by default", async () => {
    const h = setup();
    h.addSession("caller", { pid: process.pid });
    h.addSession("worker");

    const res = await h.run("worker", "run the tests");

    expect(res.code).toBe(0);
    expect(res.received()).toContain("run the tests");
    expect(lastContent(res.received())).toMatch(
      /When you're done, report back with `!use-code-cli talk caller "<your answer>" --in-reply-to [0-9a-f-]{36} --one-way`/,
    );
  });
  it("never annotates an automatic reply", async () => {
    const h = setup();
    h.addSession("caller", { pid: process.pid });
    h.addSession("worker");

    const res = await h.run("worker", "Done.\n<!-- use-code-cli:auto-reply hop=1 id=abc -->");

    expect(res.code).toBe(0);
    expect(res.received()).toContain("Done.");
    expect(res.received()).not.toContain("report back with");
    expect(res.out).toContain("looks like an automatic reply");
  });
});

describe("talk image paths", () => {
  const READ_LINE = "Read the attached";

  function withImage(h: ReturnType<typeof setup>, name = "shot.png", bytes = "png-bytes") {
    const path = join(h.home, name);
    writeFileSync(path, bytes);
    return path;
  }
  const uploads = (h: ReturnType<typeof setup>) => {
    try {
      return readdirSync(join(h.home, "uploads"));
    } catch {
      return [];
    }
  };
  const count = (text: string, part: string) => text.split(part).length - 1;

  it("uploads an existing image path under its content hash and rewrites the message", async () => {
    const h = setup();
    h.addSession("worker");
    const img = withImage(h);

    const res = await h.run("worker", `look at ${img}, then fix it`, { args: true });

    expect(res.code).toBe(0);
    const body = lastContent(res.received());
    const files = uploads(h);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[0-9a-f]{16}\.png$/);
    const uploaded = join(h.home, "uploads", files[0]!);
    expect(body).toContain(`look at [image: ${uploaded}], then fix it`);
    expect(body).not.toContain(` ${img}`);
    expect(count(body, READ_LINE)).toBe(1);
    expect(body).toContain(`before answering: ${uploaded}`);
  });

  it("several mentions and several images share one instruction line", async () => {
    await named("makes one copy for two mentions of the same file and one instruction line", async () => {
      const h = setup();
      h.addSession("worker");
      const img = withImage(h, "a.JPG");
      const twin = withImage(h, "b.jpg"); // same bytes, other name → same upload

      const res = await h.run("worker", `${img} vs ${img} vs ${twin}`, { args: true });

      const body = lastContent(res.received());
      expect(uploads(h)).toHaveLength(1);
      expect(count(body, "[image: ")).toBe(3);
      expect(count(body, READ_LINE)).toBe(1);
      expect(body).toContain("Read the attached image with");
    });
    await named("names every distinct image in the single instruction line", async () => {
      const h = setup();
      h.addSession("worker");
      const a = withImage(h, "a.png", "one");
      const b = withImage(h, "b.webp", "two");

      const body = lastContent((await h.run("worker", `${a} and ${b}.`, { args: true })).received());

      expect(uploads(h)).toHaveLength(2);
      expect(count(body, READ_LINE)).toBe(1);
      expect(body).toContain("Read the attached images with");
    });
  });

  it("leaves a path alone when it is quoted, in code, part of a URL or word, or no image", async () => {
    const cases: Record<string, (img: string) => string> = {
      "a missing path": (img) => `see ${img.replace("shot", "shoot")}`,
      "a missing @path": (img) => `look @${img.replace("shot", "shoot")}`,
      "an @ that follows a word character": (img) => `mail user@${img} about it`,
      "a non-image path": (img) => `see ${img.replace(".png", ".txt")}`,
      "a URL": () => "see https://example.com/shot.png and file:///tmp/shot.png",
      "a fenced code block": (img) => `run:\n\`\`\`\ncat ${img}\n\`\`\`\ndone`,
      "an unclosed fence": (img) => `run:\n\`\`\`\ncat ${img}`,
      "inline code": (img) => `the file \`${img}\` is the default`,
      "double-quoted text": (img) => `the docs say "save to ${img}" here`,
      "single-quoted text": (img) => `don't set it to '${img}' yet`,
      "a blockquote line": (img) => `you wrote:\n> ${img} is wrong\nok`,
    };
    for (const [label, build] of Object.entries(cases)) {
      await named(label, async () => {
        const h = setup();
        h.addSession("worker");
        const img = withImage(h);
        writeFileSync(img.replace(".png", ".txt"), "text");
        const message = build(img);

        const body = lastContent((await h.run("worker", message, { args: true })).received());

        expect(body).toContain(message);
        expect(body).not.toContain("[image: ");
        expect(body).not.toContain(READ_LINE);
        expect(uploads(h)).toHaveLength(0);
      });
    }
  });

  it("never uploads a file that is not an image within the size cap", async () => {
    const cases: Record<string, (h: ReturnType<typeof setup>) => string> = {
      "a marker naming a non-image file": (h) => {
        const secret = join(h.home, "id_rsa");
        writeFileSync(secret, "key");
        return `[image: ${secret}]`;
      },
      "an image-named symlink to a non-image file": (h) => {
        const secret = join(h.home, "id_rsa");
        writeFileSync(secret, "key");
        symlinkSync(secret, join(h.home, "shot.png"));
        return `see ${join(h.home, "shot.png")}`;
      },
      "an image over the upload size cap": (h) => `see ${withImage(h, "big.png", "x".repeat(MAX_UPLOAD_BYTES + 1))}`,
    };
    for (const [label, build] of Object.entries(cases)) {
      await named(label, async () => {
        const h = setup();
        h.addSession("worker");
        const message = build(h);

        const body = lastContent((await h.run("worker", message, { args: true })).received());

        expect(body).toContain(message);
        expect(body).not.toContain(READ_LINE);
        expect(uploads(h)).toHaveLength(0);
      });
    }
  });

  it("converts a path next to a quoted one, an @path, and a path in a --one-way message", async () => {
    await named("converts a path outside quotes while keeping the quoted mention as text", async () => {
      const h = setup();
      h.addSession("worker");
      const img = withImage(h);

      const body = lastContent((await h.run("worker", `"${img}" is here: ${img}`, { args: true })).received());

      expect(body).toContain(`"${img}" is here: [image: `);
      expect(uploads(h)).toHaveLength(1);
    });
    await named("converts an @path mention and drops the @", async () => {
      const h = setup();
      h.addSession("worker");
      const img = withImage(h);

      const body = lastContent((await h.run("worker", `look @${img} now`, { args: true })).received());

      const files = uploads(h);
      expect(files).toHaveLength(1);
      expect(body).toContain(`look [image: ${join(h.home, "uploads", files[0]!)}] now`);
      expect(body).not.toContain("@");
      expect(count(body, READ_LINE)).toBe(1);
    });
    await named("converts image paths in --one-way messages too", async () => {
      const h = setup();
      h.addSession("worker");
      const img = withImage(h);

      const body = lastContent((await h.run("worker", img, "--one-way", { args: true })).received());

      expect(body).toContain("[image: ");
      expect(count(body, READ_LINE)).toBe(1);
    });
  });

  describe("[image: <path>] markers (the web page's upload)", () => {
    const saved = process.env.USE_CODE_CLI_UPLOADS_DIR;
    afterEach(() => {
      if (saved === undefined) testEnv.unset("USE_CODE_CLI_UPLOADS_DIR");
      else testEnv.set("USE_CODE_CLI_UPLOADS_DIR", saved);
    });

    function uploadedImage(h: ReturnType<typeof setup>, dirName = "uploads", name = "1797635651151-nz8n20c3.png") {
      const dir = join(h.home, dirName);
      mkdirSync(dir, { recursive: true });
      testEnv.set("USE_CODE_CLI_UPLOADS_DIR", dir);
      const path = join(dir, name);
      writeFileSync(path, "png-bytes");
      return path;
    }

    it("an image already in uploads is used in place, with no second copy", async () => {
      await named("keeps an upload's marker in place, adds the Read instruction and makes no copy", async () => {
        const h = setup();
        h.addSession("worker");
        const image = uploadedImage(h);
        const message = `what is this?\n\n[image: ${image}]`;

        const body = lastContent((await h.run("worker", message, { args: true })).received());

        expect(body).toContain(message);
        expect(count(body, "[image: ")).toBe(1);
        expect(count(body, READ_LINE)).toBe(1);
        expect(body).toContain(`before answering: ${image}`);
        expect(uploads(h)).toEqual(["1797635651151-nz8n20c3.png"]);
      });
      await named("parses a marker whose path has spaces", async () => {
        const h = setup();
        h.addSession("worker");
        const image = uploadedImage(h, "my uploads", "a shot.png");

        const body = lastContent((await h.run("worker", `look [image:  ${image} ]`, { args: true })).received());

        expect(body).toContain(`look [image: ${image}]`);
        expect(body).toContain(`before answering: ${image}`);
      });
      await named("uses a typed path that is already in uploads in place", async () => {
        const h = setup();
        h.addSession("worker");
        const image = uploadedImage(h);

        const body = lastContent((await h.run("worker", `see ${image}`, { args: true })).received());

        expect(body).toContain(`see [image: ${image}]`);
        expect(uploads(h)).toEqual(["1797635651151-nz8n20c3.png"]);
      });
    });

    it("copies a marker's file from outside uploads under its content hash", async () => {
      const h = setup();
      h.addSession("worker");
      uploadedImage(h);
      const outside = withImage(h, "else where.png", "other-bytes");

      const body = lastContent((await h.run("worker", `[image: ${outside}]`, { args: true })).received());

      expect(body).not.toContain(outside);
      expect(uploads(h)).toHaveLength(2);
      expect(count(body, READ_LINE)).toBe(1);
    });

    it("leaves a marker alone when it names a missing file or sits in code", async () => {
      for (const [label, build] of [
        ["names a missing file", (img: string) => `[image: ${img.replace(".png", "-gone.png")}]`],
        ["sits in inline code", (img: string) => `the format is \`[image: ${img}]\``],
        ["sits in a fenced block", (img: string) => `\`\`\`\n[image: ${img}]\n\`\`\``],
      ] as const) {
        await named(label, async () => {
          const h = setup();
          h.addSession("worker");
          const message = build(uploadedImage(h));

          const body = lastContent((await h.run("worker", message, { args: true })).received());

          expect(body).toContain(message);
          expect(body).not.toContain(READ_LINE);
        });
      }
    });

    it("lists a marker and a typed path in one instruction line", async () => {
      const h = setup();
      h.addSession("worker");
      const image = uploadedImage(h);
      const typed = withImage(h, "typed.png", "typed-bytes");

      const body = lastContent((await h.run("worker", `${typed} [image: ${image}]`, { args: true })).received());

      expect(count(body, "[image: ")).toBe(2);
      expect(count(body, READ_LINE)).toBe(1);
      expect(body).toContain("Read the attached images with");
    });
  });
});
