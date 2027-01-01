/**
 * INFO: Gives the bundled React to files that the executable imports from disk.
 * REASON: Skill and method files (.mdx) are imported from ~/.use-code-cli, and their compiled code imports React.
 * A repo install finds it in node_modules, but the app has no node_modules, so `skill` and /mcp would fail.
 */
export function provideEmbeddedReact(): void {
  Bun.plugin({
    name: "embedded-react",
    setup(build) {
      const provide = (name: string, load: () => Promise<Record<string, unknown>>) =>
        build.module(name, async () => ({ exports: await load(), loader: "object" }));
      provide("react", () => import("react") as Promise<any>);
      provide("react/jsx-runtime", () => import("react/jsx-runtime") as Promise<any>);
      provide("react/jsx-dev-runtime", () => import("react/jsx-dev-runtime") as Promise<any>);
    },
  });
}
