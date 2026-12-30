// Subprocess fixture for hydration.test.ts: hydrate a server-tree route's
// server HTML from SOURCE, untransformed (what the dev bundle ships), composed
// exactly as the built wrapper does: StrictMode > AppShell > layouts > the generated root
// (tools/build-client.ts buildServerTreeRootEntry, written to a temp file).
//
//   bun hydration-source-client.ts <routeDir> <layoutAbs,...> <generatedRootAbs>   (server HTML on stdin)
// Prints JSON { errors: string[], settled: boolean, attached: number }.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

const [routeDir, layoutList, rootPath] = process.argv.slice(2);
GlobalRegistrator.register({ url: "http://localhost/fixture" });
// Components may fetch on mount; keep it pending (no network in tests).
(globalThis as any).fetch = () => new Promise(() => {});

// The server appends modulepreload links and the module script after #root.
const html = (await Bun.stdin.text()).replace(/<link rel="modulepreload"[^>]*>|<script type="module"[^>]*><\/script>/g, "");
const root = /<div id="root"[^>]*>([\s\S]*)<\/div><\/body>/.exec(html);
if (!root) throw new Error("no #root in server HTML");
const props = /<script id="__CLIENT_PROPS__"[^>]*>([\s\S]*?)<\/script>/.exec(html);
// Only #root and the boot props: no module scripts (this process imports the entry itself).
document.body.innerHTML =
  (props ? `<script id="__CLIENT_PROPS__" type="application/json">${props[1]}</script>` : "") +
  `<div id="root">${root[1]!.replace(/<script[\s\S]*?<\/script>|<link[^>]*>/g, "")}</div>`;

const errors: string[] = [];
const origError = console.error;
console.error = (...args: unknown[]) => {
  const text = args.map(String).join(" ");
  if (/hydrat|did not match|didn't match|#418|#423|#425/i.test(text)) errors.push(`console.error: ${text.slice(0, 300)}`);
};
const origReport = (globalThis as any).reportError;
(globalThis as any).reportError = (e: unknown) => errors.push(`reportError: ${String((e as Error)?.message ?? e).slice(0, 300)}`);
window.addEventListener("error", (e) => errors.push(`error: ${String((e as ErrorEvent).message).slice(0, 300)}`));

const React = await import("react");
const { hydrateRoot } = await import("react-dom/client");
const AppShell = (await import("../../../lib/web/app-shell")).default;
const Root = (await import(rootPath!)).default;
const layouts = await Promise.all((layoutList ? layoutList.split(",") : []).map(async (f) => (await import(f)).default));
const Page = (p: Record<string, unknown>) =>
  layouts.reduceRight<React.ReactElement>((child, L) => React.createElement(L, null, child), React.createElement(Root, p));
const bootProps = JSON.parse(document.getElementById("__CLIENT_PROPS__")?.textContent || "{}");
hydrateRoot(
  document.getElementById("root")!,
  // As hydrateClient (tools/build-client.ts): the whole app in StrictMode.
  React.createElement(
    React.StrictMode,
    null,
    React.createElement(AppShell, { themePath: routeDir!, Component: Page, props: bootProps, location: `/${routeDir}` }),
  ),
  {
    onRecoverableError: (e: unknown) => errors.push(`recoverable: ${String((e as Error)?.message ?? e).slice(0, 300)}`),
    onUncaughtError: (e: unknown) => errors.push(`uncaught: ${String((e as Error)?.message ?? e).slice(0, 300)}`),
  },
);

// Hydrated = elements carry React fibers; done when the count stops changing.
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
    settled = stable >= STABLE_TICKS;
    break;
  }
}
console.error = origError;
(globalThis as any).reportError = origReport;
process.stdout.write(JSON.stringify({ errors, settled, attached: attached() }));
process.exit(0);
