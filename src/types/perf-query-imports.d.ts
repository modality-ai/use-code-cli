// Bun resolves `?perf-…=1` query strings as cache-busting imports so a test can
// get a fresh module instance. TypeScript has no notion of query strings, so
// each specifier is declared here (wildcard declarations allow only one `*`).

declare module "*?perf-project=1" {
  const mod: any;
  export = mod;
}

declare module "*?perf-projects=1" {
  const mod: any;
  export = mod;
}

declare module "*?perf-integration=1" {
  const mod: any;
  export = mod;
}
