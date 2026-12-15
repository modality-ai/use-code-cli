import AddonResizer from "./AddonResizer.client";

/**
 * /my/addon route: the three-column shell (see AddonResizer.client.tsx, which
 * owns the markup and the drag-to-resize behaviour for both rails).
 *
 * The page returns its client boundary directly - the same shape as every
 * other client route - so the tree the server renders at #root is exactly the
 * tree that hydrates there. The nav rail is rendered by AppShell around it.
 */
export default function AddonPage() {
  return <AddonResizer />;
}
