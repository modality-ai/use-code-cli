import { describe, expect, test } from "bun:test";
import { createContext, forwardRef, memo, Suspense, useState, type ReactNode } from "react";
import { Component } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { decodePayload, renderToPayload, searchParamsOf, ServerTreeError, type ClientRegistry } from "../server-tree";
import { inTurn } from "../../__tests__/named-cases";

// "use client" stand-ins: they hold state, so only a reference may cross.
function Counter({ start, label, children }: { start: number; label?: ReactNode; children?: ReactNode }) {
  const [count] = useState(start);
  return (
    <section data-count={count}>
      {label}
      {children}
    </section>
  );
}
const Fancy = memo(function Fancy({ tone }: { tone: { color: string; $: string } }) {
  return <i style={{ color: tone.color }} data-dollar={tone.$} />;
});
const REGISTRY: ClientRegistry = {
  "src/web/x/Counter.tsx#Counter": Counter,
  "src/web/x/Fancy.tsx#Fancy": Fancy,
};

/** The point of it all: decoding what was encoded renders the same HTML. */
async function roundTrip(element: ReactNode) {
  const payload = await renderToPayload(element, REGISTRY);
  // Exactly what the browser receives: plain JSON.
  const wire = JSON.parse(JSON.stringify(payload));
  expect(wire).toEqual(payload);
  return { payload: wire, html: renderToStaticMarkup(<>{decodePayload(wire, REGISTRY)}</>) };
}

describe("renderToPayload / decodePayload", () => {
  test("elements, text, attributes, keys and lists survive, the same every time", () => inTurn({
    "copies HTML elements, text, numbers and attributes": async () => {
      const page = (
        <main className="p-3" style={{ minWidth: 320 }} data-column="main" hidden={false}>
          <span>Main</span>
          {42}
          {null}
          {false}
          <img alt="" src="/x.png" />
        </main>
      );
      const { html } = await roundTrip(page);
      expect(html).toBe(renderToStaticMarkup(page));
    },
    "keeps keys, lists and fragments": async () => {
      const items = ["a", "b"];
      const page = (
        <ul>
          {items.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      );
      const { payload, html } = await roundTrip(page);
      expect(html).toBe("<ul><li>a</li><li>b</li></ul>");
      expect(JSON.stringify(payload)).toContain('"key":"a"');
    },
    "decodes the same payload to the same tree every time": async () => {
      const payload = await renderToPayload(<Counter start={2}><em>x</em></Counter>, REGISTRY);
      const a = renderToStaticMarkup(<>{decodePayload(payload, REGISTRY)}</>);
      const b = renderToStaticMarkup(<>{decodePayload(payload, REGISTRY)}</>);
      expect(a).toBe(b);
    },
  }));

  test("runs server components, including async ones, on the server only", async () => {
    let calls = 0;
    async function Title({ text }: { text: string }) {
      calls += 1;
      await Promise.resolve();
      return <h1>{text.toUpperCase()}</h1>;
    }
    function Page() {
      return (
        <>
          <Title text="addon" />
          <p>body</p>
        </>
      );
    }
    const { payload, html } = await roundTrip(<Page />);
    expect(calls).toBe(1);
    expect(html).toBe("<h1>ADDON</h1><p>body</p>");
    // No trace of the server components in what the browser gets.
    expect(JSON.stringify(payload)).not.toContain("Title");
  });

  test("client components travel as references, with their props and children", () => inTurn({
    "sends client components as references with their props": async () => {
      const { payload, html } = await roundTrip(<Counter start={3} />);
      expect(payload).toEqual({ $: "ref", id: "src/web/x/Counter.tsx#Counter", props: { start: 3 } });
      expect(html).toBe('<section data-count="3"></section>');
    },
    "passes server-rendered children and element props into a client component": async () => {
      const page = (
        <Counter start={1} label={<b>Right</b>}>
          <span>from the server</span>
        </Counter>
      );
      const { html } = await roundTrip(page);
      expect(html).toBe('<section data-count="1"><b>Right</b><span>from the server</span></section>');
    },
  }));

  test("recognises memo-wrapped client components and keeps user data with a $ key intact", async () => {
    const { html } = await roundTrip(<Fancy tone={{ color: "red", $: "dollar" }} />);
    expect(html).toBe('<i style="color:red" data-dollar="dollar"></i>');
  });
});

describe("what cannot cross to the browser", () => {
  const fails = (element: ReactNode, message: RegExp) =>
    expect(renderToPayload(element, REGISTRY)).rejects.toThrow(message);

  test("what cannot cross to the browser is refused as a ServerTreeError, with its path", () => inTurn({
    "a function prop on a client component, with its path": async () => {
      function Page() {
        return <Counter start={1} label={undefined} {...{ onPick: () => {} }} />;
      }
      await fails(<Page />, /function onPick cannot be sent to the browser; move it into the "use client" component \(at Page > Counter\.onPick\)/);
    },
    "an event handler on an HTML element": async () => {
      await fails(<button onClick={function save() {}}>x</button>, /function save cannot be sent to the browser; .* \(at button\.onClick\)/);
    },
    "dates, maps and class instances": async () => {
      await fails(<Counter start={1} {...{ when: new Date(0) }} />, /a Date cannot be sent to the browser; pass plain JSON/);
      await fails(<Counter start={1} {...{ seen: new Map() }} />, /a Map cannot be sent/);
      class Point {
        x = 1;
      }
      await fails(<Counter start={1} {...{ at: new Point() }} />, /an instance of Point cannot be sent/);
    },
    "non-finite numbers": async () => {
      await fails(<Counter start={Number.NaN} />, /NaN cannot be sent to the browser/);
    },
    "context providers, Suspense and forwardRef in the server tree": async () => {
      const Ctx = createContext(0);
      await fails(<Ctx.Provider value={1}><p /></Ctx.Provider>, /is not supported in a server component/);
      await fails(<Suspense><p /></Suspense>, /is not supported in a server component/);
      const Fwd = forwardRef<HTMLParagraphElement>(function Fwd(_props, ref) {
        return <p ref={ref} />;
      });
      await fails(<Fwd />, /Fwd is not supported in a server component/);
    },
    "class components": async () => {
      class Old extends Component {
        render() {
          return <p />;
        }
      }
      await fails(<Old />, /class component Old cannot be a server component/);
    },
    "errors are ServerTreeError": async () => {
      await expect(renderToPayload(<button onClick={() => {}} />, REGISTRY)).rejects.toBeInstanceOf(ServerTreeError);
    },
  }));

  test("an unknown client component fails, and never runs on the server", () => inTurn({
    "a reference the browser registry does not have": async () => {
      const payload = await renderToPayload(<Counter start={1} />, REGISTRY);
      expect(() => decodePayload(payload, {})).toThrow(/client component src\/web\/x\/Counter\.tsx#Counter is not in this route's registry/);
    },
    "a client component missing from the route's registry fails, never runs as a server component": async () => {
      // Known to the app ("use client" module index) but not to this route.
      let ran = false;
      function Picker() {
        ran = true;
        return <p />;
      }
      const ALL: ClientRegistry = { ...REGISTRY, "src/web/y/Picker.tsx#Picker": Picker };
      await expect(renderToPayload(<main><Picker /></main>, REGISTRY, { clientComponents: ALL })).rejects.toThrow(
        /client component Picker \(src\/web\/y\/Picker\.tsx#Picker\) is not in this route's registry, so the browser could not render it; .* \(at main > Picker\)/,
      );
      expect(ran).toBe(false);
      // A memo-wrapped client export is matched by identity too.
      const Wrapped = memo(Picker);
      await expect(
        renderToPayload(<Wrapped />, REGISTRY, { clientComponents: { "src/web/y/Picker.tsx#Wrapped": Wrapped } }),
      ).rejects.toThrow(/client component Picker \(src\/web\/y\/Picker\.tsx#Wrapped\) is not in this route's registry/);
    },
  }));
});

describe("searchParamsOf", () => {
  test("keeps a repeated key's values as an array and a single one as a string", () => {
    expect(searchParamsOf(new URL("http://x/p?tag=a&tag=b&start=4&empty="))).toEqual({ tag: ["a", "b"], start: "4", empty: "" });
  });
});
