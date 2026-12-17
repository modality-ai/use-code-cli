import { createElement, Fragment, isValidElement, type ComponentType, type ReactElement, type ReactNode } from "react";

/**
 * Server component pages: the payload a server page renders to, and the
 * decoder both sides use to turn it back into React elements.
 *
 * A server page (page.tsx without "use client") never ships to the browser.
 * On the server, renderToPayload() walks what it renders: HTML elements and
 * fragments are copied as data, components from "use client" modules become
 * references (an id plus their props), and every other function component is
 * a server component - called (awaited when async) and walked in turn. The
 * payload is JSON; the browser decodes it with a registry of the route's
 * client components, and the server renders the same decoded tree, so both
 * sides match by construction.
 *
 * Like React Server Components, only serializable values cross: functions,
 * dates, class instances and the like fail with the path to the bad value.
 */

export type TreeNode =
  | string
  | number
  | null
  | TreeNode[]
  | { $: "el"; type: string; key?: string; props: TreeProps }
  | { $: "frag"; key?: string; children: TreeNode }
  | { $: "ref"; id: string; key?: string; props: TreeProps };

/** Props of an element or reference: JSON values, with React content tagged. */
type TreeProps = { [name: string]: TreeValue };

/** A prop value: JSON, React content ({ $: "node" }) or an escaped object ({ $: "obj" }). */
type TreeValue =
  | string
  | number
  | boolean
  | null
  | TreeValue[]
  | { $: "node"; node: TreeNode }
  | { $: "obj"; value: { [key: string]: TreeValue } };

/** The route's client components by reference id ("src/web/x/Y.tsx#Y"). */
export type ClientRegistry = Record<string, ComponentType<any>>;

/** A "use client" module and its value exports. */
export interface ClientModule {
  file: string;
  exports: string[];
}

/**
 * public/dist/server-tree.json, written by tools/build-client.ts: each
 * server-tree route's client modules (its registry) and every "use client"
 * module in src/web (the guard against an unregistered client component).
 * Its routes are the server-tree routes: the build derives them from each
 * page's source (isServerTreePage), and the server reads them from here, so
 * there is no route list to maintain by hand.
 */
export interface ServerTreeManifest {
  routes: Record<string, ClientModule[]>;
  clients: ClientModule[];
  /**
   * Every page the build saw, by route dir, so the server can tell a page
   * added or flipped since the last client build from one the build knows.
   * Absent when there is no build or it predates the index.
   */
  pages?: Record<string, PageKind>;
}

/** How the build ships a page: server component, its own client entry, or no browser code. */
export type PageKind = "server-tree" | "client-entry" | "server-only";

export const SERVER_TREE_MANIFEST = "server-tree.json";

/** A server page's query: a key given more than once maps to all its values, like Next.js. */
export type SearchParams = Record<string, string | string[]>;

export function searchParamsOf(url: URL): SearchParams {
  const out: SearchParams = {};
  for (const key of new Set(url.searchParams.keys())) {
    const values = url.searchParams.getAll(key);
    out[key] = values.length === 1 ? values[0]! : values;
  }
  return out;
}

/** Registry id of one client export: "src/web/x/Y.tsx#Y". */
export const clientRefId = (file: string, name: string) => `${file}#${name}`;

/**
 * Named exports first, "default" last: a component exported both ways gets
 * its named id (idsOf keeps the first). The browser root and the server
 * registry must both register in this order, or the ids differ.
 */
export const registrationOrder = (exports: string[]): string[] => [
  ...exports.filter((name) => name !== "default"),
  ...exports.filter((name) => name === "default"),
];

export class ServerTreeError extends Error {
  constructor(message: string, path: string[]) {
    super(`server tree: ${message} (at ${path.join(" > ") || "page"})`);
    this.name = "ServerTreeError";
  }
}

/** Reverse lookup: client component -> id. Built once per registry. */
const idsByRegistry = new WeakMap<ClientRegistry, Map<unknown, string>>();
function idsOf(registry: ClientRegistry): Map<unknown, string> {
  let ids = idsByRegistry.get(registry);
  if (!ids) {
    // One component may be registered under several ids (a named export and
    // the default export of the same function): the first id wins, and the
    // registry lists named exports before "default".
    ids = new Map();
    for (const [id, component] of Object.entries(registry)) if (!ids.has(component)) ids.set(component, id);
    idsByRegistry.set(registry, ids);
  }
  return ids;
}

type Named = { displayName?: string; name?: string; render?: Named; type?: Named } | null;
/** A readable name: tag, displayName, function name, or what forwardRef / memo wrap. */
const nameOf = (type: unknown): string => {
  if (typeof type === "string") return type;
  const t = type as Named;
  return t?.displayName || t?.name || t?.render?.name || t?.type?.name || "Anonymous";
};

/** Looks a component up among every client component the app has: its id, or undefined. */
export type ClientIndex = (type: unknown) => Promise<string | undefined>;

interface RenderToPayloadOptions {
  /**
   * Every client component the app has, by reference id (all "use client"
   * modules, not just this route's: tools/build-client.ts clientModuleIndex),
   * as a registry or a lookup that loads modules on demand.
   * A component found here but missing from the route's registry is an error,
   * never silently run as a server component.
   */
  clientComponents?: ClientRegistry | ClientIndex;
}

/**
 * Render a server page's element to its payload. `registry` holds the route's
 * client components; any other function component is run here as a server
 * component.
 */
export async function renderToPayload(
  element: ReactNode,
  registry: ClientRegistry,
  options: RenderToPayloadOptions = {},
): Promise<TreeNode> {
  const all = options.clientComponents;
  let known: ClientIndex | undefined;
  if (typeof all === "function") known = all;
  else if (all) known = async (type) => idsOf(all).get(type);
  return encodeNode(element, { ids: idsOf(registry), known }, []);
}

/** What the walk looks components up in: this route's registry, and all known clients. */
interface Lookup {
  ids: Map<unknown, string>;
  known?: ClientIndex;
}

async function encodeNode(node: ReactNode, ids: Lookup, path: string[]): Promise<TreeNode> {
  if (node === null || node === undefined || typeof node === "boolean") return null;
  if (typeof node === "string") return node;
  if (typeof node === "number") {
    if (!Number.isFinite(node)) throw new ServerTreeError(`${node} cannot be rendered`, path);
    return node;
  }
  if (Array.isArray(node)) return Promise.all(node.map((child) => encodeNode(child, ids, path)));
  if (isValidElement(node)) return encodeElement(node, ids, path);
  if (typeof (node as { then?: unknown }).then === "function") {
    return encodeNode(await (node as unknown as Promise<ReactNode>), ids, path);
  }
  throw new ServerTreeError(`${describe(node)} is not renderable`, path);
}

async function encodeElement(element: ReactElement, ids: Lookup, path: string[]): Promise<TreeNode> {
  const { type } = element;
  const props = (element.props ?? {}) as Record<string, unknown>;
  const key = element.key === null ? undefined : String(element.key);
  const here = [...path, nameOf(type)];

  // A client component (checked first: it may be a memo / forwardRef object).
  const id = ids.ids.get(type);
  if (id !== undefined) {
    return withKey({ $: "ref", id, props: await encodeProps(props, ids, here) }, key);
  }
  // Tags and fragments are never client components: skip the (possibly loading) index.
  const elsewhere = typeof type === "string" || type === Fragment ? undefined : await ids.known?.(type);
  if (elsewhere !== undefined) {
    throw new ServerTreeError(
      `client component ${nameOf(type)} (${elsewhere}) is not in this route's registry, so the browser could not ` +
        `render it; import it from the page or one of its server components`,
      here,
    );
  }
  if (typeof type === "string") {
    if ("ref" in props && props.ref != null) throw new ServerTreeError(`<${type}> has a ref`, here);
    return withKey({ $: "el", type, props: await encodeProps(props, ids, here) }, key);
  }
  if (type === Fragment) {
    return withKey({ $: "frag", children: await encodeNode(props.children as ReactNode, ids, here) }, key);
  }
  if (typeof type === "function") {
    if ((type as { prototype?: { isReactComponent?: unknown } }).prototype?.isReactComponent) {
      throw new ServerTreeError(`class component ${nameOf(type)} cannot be a server component`, here);
    }
    // A server component: run it here (it may be async) and walk the result.
    const rendered = await (type as (p: unknown) => ReactNode | Promise<ReactNode>)(props);
    return encodeNode(rendered, ids, here);
  }
  throw new ServerTreeError(
    `${nameOf(type) === "Anonymous" ? "this element type" : nameOf(type)} is not supported in a server component ` +
      `(context providers, Suspense, memo and forwardRef belong in a "use client" component)`,
    here,
  );
}

type KeyedNode = Extract<TreeNode, { $: string }>;

function withKey(node: KeyedNode, key: string | undefined): KeyedNode {
  if (key !== undefined) node.key = key;
  return node;
}

async function encodeProps(props: Record<string, unknown>, ids: Lookup, path: string[]): Promise<TreeProps> {
  const out: TreeProps = {};
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || name === "key" || (name === "ref" && value == null)) continue;
    if (name === "children") {
      out.children = { $: "node", node: await encodeNode(value as ReactNode, ids, path) };
      continue;
    }
    out[name] = await encodeValue(value, ids, [...path.slice(0, -1), `${path[path.length - 1]}.${name}`]);
  }
  return out;
}

async function encodeValue(value: unknown, ids: Lookup, path: string[]): Promise<TreeValue> {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new ServerTreeError(`${value} cannot be sent to the browser`, path);
    return value;
  }
  if (value === undefined) return null;
  if (isValidElement(value)) return { $: "node", node: await encodeElement(value, ids, path) };
  if (Array.isArray(value)) {
    // An array holding React content is content (a list of nodes), not data.
    if (value.some((item) => isValidElement(item))) return { $: "node", node: await encodeNode(value as ReactNode, ids, path) };
    return Promise.all(value.map((item, index) => encodeValue(item, ids, [...path, `[${index}]`])));
  }
  if (typeof value === "function") {
    throw new ServerTreeError(
      `${nameOf(value) === "Anonymous" ? "a function" : `function ${nameOf(value)}`} cannot be sent to the browser; ` +
        `move it into the "use client" component`,
      path,
    );
  }
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new ServerTreeError(`${describe(value)} cannot be sent to the browser; pass plain JSON`, path);
    }
    const entries: { [key: string]: TreeValue } = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      entries[key] = await encodeValue(item, ids, [...path, key]);
    }
    // Every plain object is wrapped, so user data can never be mistaken for a tag.
    return { $: "obj", value: entries };
  }
  throw new ServerTreeError(`${describe(value)} cannot be sent to the browser`, path);
}

function describe(value: unknown): string {
  if (typeof value === "bigint") return "a bigint";
  if (typeof value === "symbol") return "a symbol";
  if (value instanceof Date) return "a Date";
  if (value instanceof Map) return "a Map";
  if (value instanceof Set) return "a Set";
  const ctor = (value as { constructor?: { name?: string } } | null)?.constructor?.name;
  return ctor ? `an instance of ${ctor}` : `a ${typeof value}`;
}

/**
 * Turn a payload back into React elements, with the route's client components.
 * Used by the browser entry and by the server's own render, so both trees are
 * built by the same code.
 */
export function decodePayload(node: TreeNode, registry: ClientRegistry): ReactNode {
  if (node === null || typeof node === "string" || typeof node === "number") return node;
  if (Array.isArray(node)) return node.map((child) => decodePayload(child, registry));
  if (node.$ === "frag") return build(Fragment, node.key, {}, node.children, registry);
  if (node.$ === "el") return build(node.type, node.key, node.props, undefined, registry);
  const component = registry[node.id];
  if (!component) throw new Error(`server tree: client component ${node.id} is not in this route's registry`);
  return build(component, node.key, node.props, undefined, registry);
}

function build(
  type: string | ComponentType<any> | typeof Fragment,
  key: string | undefined,
  props: TreeProps,
  fragmentChildren: TreeNode | undefined,
  registry: ClientRegistry,
): ReactElement {
  const decoded: Record<string, unknown> = {};
  let children: TreeNode | undefined = fragmentChildren;
  for (const [name, value] of Object.entries(props)) {
    if (name === "children" && isNode(value)) children = value.node;
    else decoded[name] = decodeValue(value, registry);
  }
  if (key !== undefined) decoded.key = key;
  if (children === undefined) return createElement(type as string, decoded);
  const content = decodePayload(children, registry);
  // A top-level child list goes in as separate arguments, as JSX writes it,
  // so React treats it as static children (no list-key warnings).
  return Array.isArray(content)
    ? createElement(type as string, decoded, ...content)
    : createElement(type as string, decoded, content);
}

function isNode(value: TreeValue): value is { $: "node"; node: TreeNode } {
  return typeof value === "object" && value !== null && !Array.isArray(value) && value.$ === "node";
}

function decodeValue(value: TreeValue, registry: ClientRegistry): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => decodeValue(item, registry));
  if (value.$ === "node") return decodePayload(value.node, registry);
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value.value)) out[key] = decodeValue(item, registry);
  return out;
}
