# mod-ui: the interface as data

The interface is a JSON tree. A layout file rearranges built-in mods; it never runs code.

## Files (`~/.use-code-cli/`)

| File | What it decides | When it applies |
|---|---|---|
| `layouts/<name>.json` | one layout (a tree) | active layout, see settings |
| `settings.json` | `{ "layout": "<name>", "theme": "light" \| "dark" }` | next load (dev: within a second) |
| `theme.json` | light/dark token VALUES only - never arbitrary CSS | next load |
| `keys.json` | shortcut -> command only - never arbitrary code | next load |

Missing file: the built-in default is used and **nothing is written**. Invalid file: the last good version keeps being served and the problem is written to `layouts/<name>.error`.

## Layout tree

Nodes are exactly four kinds:

```jsonc
{
  "name": "default", "version": 1,
  "root": {
    "id": "main", "type": "column", "size": { "weight": 1 },
    "children": [
      { "id": "nav", "type": "block", "hidden": true,
        "responsive": [{ "from": "lg", "hidden": false }],
        "content": { "mod": "side-nav", "props": {} } },
      { "id": "transcript", "type": "block", "size": { "weight": 1 },
        "content": { "mod": "session-transcript" } }
    ]
  }
}
```

- `block`: a leaf - `content: { mod, props? }` plus `size`.
- `row` / `column`: children side by side / stacked.
- `stack`: children in one cell, one shown at a time.
- `size`: `{ "px": 200 }` (fixed) or `{ "weight": 1 }` (share of the leftover space).
- Optional on any node: `hidden`, `resizable` (accepted, drag is a later pass), `divider` (a rule before this node).
- `responsive`: rules applied in order, last match wins. `from` (min-width) / `until` (max-width) use `sm md lg xl` = 640/768/1024/1280px, and each rule may set `hidden` or `size`.
- Block `id`s are unique in one layout; commands target blocks by id.

One layout serves PC and mobile: use `responsive` rules, never a second `mobile.json`.

## Mods

Registered in `src/lib/web/mods.tsx`; each has a `mod.json` in `src/mods/` (name, version, source, slots, reads, commands, permissions). Phase 1 mods are all built-in; a layout can only name registered mods.

A mod that throws stops only its own cell: the cell shows an error card (with Retry), the rest renders, and the error is reported to the status bar. An unknown mod name shows a card listing the available mods - the layout is still valid.

## Commands

```bash
use-code-cli layout show                  # active layout, blocks, any validation error
use-code-cli layout switch <name>
use-code-cli layout set <block-id> --mod <mod>
use-code-cli layout clone <name> --as <new>   # default = the built-in layout
use-code-cli layout delete <name>             # the built-in default cannot be deleted
use-code-cli layout reset
use-code-cli ui blocks                   # registered mods + the active layout's blocks
use-code-cli ui layouts
use-code-cli ui reset
use-code-cli theme [light|dark]
```

## Live updates

Dev (`NODE_ENV` not `production`): the page subscribes to `/my/api/layout/events` (SSE). Saving a layout file or changing `settings.json` redraws within a second; the stream watches `layouts/` and polls settings once a second. Production: the layout is read on page load only.

## Escape hatch

`⌃⌥⇧Esc` always returns to the built-in default interface. It is hardcoded and `keys.json` cannot rebind it.

## Migration note

The old hardcoded page tree is still the source of truth until the built-in `default` layout passes a browser visual diff against `/my/sessions`, `/my/session/<name>`, `/my/projects` and a narrow width (plan Q5). Until then the layout engine renders a preview whose blocks use the `placeholder` mod.
