// Subprocess fixture for hydration.test.ts: hydrate server HTML with the BUILT
// route entry (public/dist/.../X.js) exactly as the browser would - the
// entry's own wrapper reads #root and __CLIENT_PROPS__ and hydrates - and
// report React hydration errors.
//
//   bun hydration-bundle-client.ts <entryAbsPath>   (server HTML on stdin)
// Prints JSON { errors: string[], settled: boolean, attached: number }.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

const [entry] = process.argv.slice(2);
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

await import(entry!);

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
