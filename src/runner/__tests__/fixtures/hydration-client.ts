// Subprocess fixture for hydration.test.ts: hydrate server HTML with the same
// component tree the browser bundle ships, and report React hydration errors.
//
//   bun hydration-client.ts <bundle> <clientAbsPath>   (server HTML on stdin)
//   bundle: "prod" -> tree transformed exactly like the production bundle
//                     (tools/auto-lazy applyAutoLazy, as the build-client plugin)
//           "dev"  -> untransformed, like build:client --dev
// Prints JSON { errors: string[], settled: boolean, lazyChunks: number } on stdout.
// The HTML is read only after every import has loaded, so the test can start
// this process alongside the SSR process and overlap their startup.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { dirname, join } from "node:path";

const [bundle, clientPath] = process.argv.slice(2);
const repoRoot = join(import.meta.dir, "..", "..", "..", "..");

GlobalRegistrator.register({ url: "http://localhost/fixture" });
// Components open SSE/fetch on mount; keep them pending (no network in tests).
(globalThis as any).fetch = () => new Promise(() => {});

// Lazy chunk paths seen by the transform; preloaded before hydrating so React
// resolves every boundary in a few ticks instead of a fixed wait.
const lazyChunks = new Set<string>();

if (bundle === "prod") {
  const { applyAutoLazy } = await import(join(repoRoot, "tools", "auto-lazy.ts"));
  const { readWebSources } = await import(join(repoRoot, "tools", "build-client.ts"));
  const sources = readWebSources(repoRoot);
  const webDir = join(repoRoot, "src", "web");
  Bun.plugin({
    name: "client-auto-lazy",
    setup(build) {
      build.onLoad({ filter: /\.tsx$/ }, async (args) => {
        const code = await Bun.file(args.path).text();
        if (!args.path.startsWith(webDir + "/")) return { contents: code, loader: "tsx" };
        const rel = args.path.slice(repoRoot.length + 1);
        const out: string = applyAutoLazy(code, rel, sources) ?? code;
        for (const m of out.matchAll(/lazy\(\(\) => import\(("[^"]+")\)\)/g)) {
          lazyChunks.add(Bun.resolveSync(JSON.parse(m[1]!), dirname(args.path)));
        }
        return { contents: out, loader: "tsx" };
      });
    },
  });
} else if (bundle !== "dev") {
  throw new Error(`unknown bundle ${bundle}`);
}

const React = await import("react");
const { hydrateRoot } = await import("react-dom/client");
const Component = (await import(clientPath!)).default;
await Promise.all([...lazyChunks].map((p) => import(p)));

const html = await Bun.stdin.text();
// Parse the document and take #root's children: React's streaming tail (the
// hidden recovery divs, the $RC/$RS inline scripts) sits after the root, and
// assigning it into #root via innerHTML would EXECUTE those scripts and
// rewrite the DOM before hydration - a self-inflicted mismatch. The parser
// runs them nowhere; only #root's subtree is copied out.
const root = /<div id="root"[^>]*>([\s\S]*?)(?:<script>\$RC\(|<\/body>)/.exec(html);
if (!root) throw new Error("no #root in server HTML");
document.body.innerHTML = `<div id="root">${root[1]}</div>`;
if (process.env.DUMP_HTML) (await import("node:fs")).writeFileSync(process.env.DUMP_HTML, root[1]!);
const propsMatch = /id="__CLIENT_PROPS__"[^>]*>([\s\S]*?)<\/script>/.exec(html);
const props = propsMatch ? JSON.parse(propsMatch[1]!) : {};

const errors: string[] = [];
const origError = console.error;
console.error = (...args: unknown[]) => {
  const text = args.map(String).join(" ");
  if (/hydrat|did not match|didn't match/i.test(text)) errors.push(`console.error: ${text.slice(0, 4000)}`);
};
hydrateRoot(document.getElementById("root")!, React.createElement(Component, props), {
  onRecoverableError: (e: unknown) => errors.push(`recoverable: ${String((e as Error)?.message ?? e).slice(0, 4000)}`),
  onUncaughtError: (e: unknown) => errors.push(`uncaught: ${String((e as Error)?.message ?? e).slice(0, 300)}`),
});
// Hydration is done when the count of fiber-attached elements stops changing
// for a few ticks (chunks are preloaded, so no boundary waits on I/O).
const rootEl = document.getElementById("root")!;
const attached = () =>
  Array.from(rootEl.querySelectorAll("*")).filter((el) => Object.keys(el).some((k) => k.startsWith("__reactFiber$"))).length;
const STABLE_TICKS = 5;
const deadline = Date.now() + 5_000;
let last = -1;
let stable = 0;
let settled = false;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 2));
  const now = attached();
  stable = now > 0 && now === last ? stable + 1 : 0;
  last = now;
  if (stable >= STABLE_TICKS || errors.length) {
    settled = true;
    break;
  }
}
console.error = origError;
if (process.env.DUMP_AFTER) (await import("node:fs")).writeFileSync(process.env.DUMP_AFTER, rootEl.innerHTML);
process.stdout.write(JSON.stringify({ errors, settled, lazyChunks: lazyChunks.size }));
process.exit(0);
