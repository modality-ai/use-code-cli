// Subprocess fixture for hydration.test.ts: hydrate server HTML with the same
// component tree the browser bundle ships, and report React hydration errors.
//
//   bun hydration-client.ts <bundle> <clientAbsPath> <htmlFile>
//   bundle: "prod" -> tree transformed exactly like the production bundle
//                     (tools/auto-lazy applyAutoLazy, as the build-client plugin)
//           "dev"  -> untransformed, like build:client --dev
// Prints JSON { errors: string[] } on stdout.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { join } from "node:path";

const [bundle, clientPath, htmlFile] = process.argv.slice(2);
const html = await Bun.file(htmlFile!).text();
const repoRoot = join(import.meta.dir, "..", "..", "..", "..");

GlobalRegistrator.register({ url: "http://localhost/fixture" });
// Components open SSE/fetch on mount; keep them pending (no network in tests).
(globalThis as any).fetch = () => new Promise(() => {});

const root = /<div id="root"[^>]*>([\s\S]*)<\/div><\/body>/.exec(html);
if (!root) throw new Error("no #root in server HTML");
document.body.innerHTML = `<div id="root">${root[1]}</div>`;
const propsMatch = /id="__CLIENT_PROPS__"[^>]*>([\s\S]*?)<\/script>/.exec(html);
const props = propsMatch ? JSON.parse(propsMatch[1]!) : {};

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
        return { contents: applyAutoLazy(code, rel, sources) ?? code, loader: "tsx" };
      });
    },
  });
} else if (bundle !== "dev") {
  throw new Error(`unknown bundle ${bundle}`);
}

const React = await import("react");
const { hydrateRoot } = await import("react-dom/client");
const Component = (await import(clientPath!)).default;

const errors: string[] = [];
const origError = console.error;
console.error = (...args: unknown[]) => {
  const text = args.map(String).join(" ");
  if (/hydrat|did not match|didn't match/i.test(text)) errors.push(`console.error: ${text.slice(0, 300)}`);
};
hydrateRoot(document.getElementById("root")!, React.createElement(Component, props), {
  onRecoverableError: (e: unknown) => errors.push(`recoverable: ${String((e as Error)?.message ?? e).slice(0, 300)}`),
  onUncaughtError: (e: unknown) => errors.push(`uncaught: ${String((e as Error)?.message ?? e).slice(0, 300)}`),
});
// Let lazy chunks resolve and hydration finish.
await new Promise((r) => setTimeout(r, 1200));
console.error = origError;
process.stdout.write(JSON.stringify({ errors }));
process.exit(0);
