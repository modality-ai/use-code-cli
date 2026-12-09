# Design System — use-code-cli Web UI

Source of truth: `src/styles/index.css` (Tailwind v4 `@theme`). Every token below is a
real custom property in that file; colors declare a light value with a
`prefers-color-scheme: dark` override on the same property.

## Typography

| Token | Value | Utility |
|---|---|---|
| `font.display` | "Outfit", "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", sans-serif | `font-display` |
| `font.body` | "Geist", "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", sans-serif | `font-body` |
| `font.code` | "IBM Plex Mono", ui-monospace, SFMono-Regular, monospace | `font-code` |

## Radius

| Token | Value | Utility |
|---|---|---|
| `radius.sm` | 4px | `rounded-sm` |
| `radius.lg` | 16px | `rounded-lg` |
| `radius.card` | 20px | `.schedule-card` (CSS) |
| `radius.pill` | 14px | `rounded-pill` |

## Elevation

| Token | Value | Tailwind utility |
|---|---|---|
| `shadow.pinned` | 0 10px 16px -6px rgb(0 0 0 / 0.35) | `shadow-md` (approximates the pinned shadow; arbitrary value removed) |

Use: the session transcript pinned context chip (`#context-bar`) and its
expand panel ("pinned message") both float over the scrolling transcript with
this shadow. Apply it to other floating overlays pinned over scrollable
content; combine with `bg-surface` + a `border`.

## Spacing

Spacing uses Tailwind's default numeric scale (`--spacing: 0.25rem`). The
former named tokens (`--spacing-xs` … `--spacing-section`) were removed: names
such as `sm`/`md`/`lg` collide with Tailwind's container scale and silently
hijacked utilities like `max-w-sm` (8px instead of 24rem).

| Utility | Value | Used for |
|---|---|---|
| `*-1` | 4px | tight label spacing (`mb-1`) |
| `*-2` | 8px | grouped metadata (`mb-2`) |
| `*-4` | 16px | section rhythm (`mb-4`, `mt-4`, `p-4`) |
| `*-6` | 24px | page shell (`my-6`) |
| `*-8` | 32px | larger separation |
| `*-16` | 64px | page-level sections |

## Colors

| Token | Light | Dark | Utility |
|---|---|---|---|
| `color.paper` | #f6f5f1 | #1a1b1e | `bg-paper` |
| `color.surface` | #ffffff | #22252a | `bg-surface` |
| `color.shell` | #e9e7e0 | #2d3138 | `bg-shell` |
| `color.border` | #c9c6bd | #3a3e44 | `border-border` |
| `color.text.primary` | #1d1d1b | #e8e6e1 | `text-text-primary` |
| `color.text.muted` | #5e5c57 | #94a3b8 | `text-text-muted` |
| `color.accent.collaboration` | #0b6560 | #4dacb2 | `text-accent-collaboration` |
| `color.teal.soft` | #ddf0ee | #24413f | `bg-teal-soft` |
| `color.teal.line` | #c2d9d7 | #355d59 | `border-teal-line` |
| `color.orange` | #a8410c | #e07b45 | `text-orange` |
| `color.accent.po` | #5f3a9e | #a98be0 | `bg-accent-po` |
| `color.po.soft` | #ece6f6 | #33294a | `bg-po-soft` |
| `color.focus` | rgba(11, 101, 96, .45) | rgba(77, 172, 178, .45) | `ring-focus` |

## Full Token JSON

```json
{
  "theme": "use-code-cli",
  "source": "src/styles/index.css",
  "tokens": [
    { "path": "color.paper", "type": "color", "value": "#f6f5f1", "dark": "#1a1b1e" },
    { "path": "color.surface", "type": "color", "value": "#ffffff", "dark": "#22252a" },
    { "path": "color.shell", "type": "color", "value": "#e9e7e0", "dark": "#2d3138" },
    { "path": "color.border", "type": "color", "value": "#c9c6bd", "dark": "#3a3e44" },
    { "path": "color.text.primary", "type": "color", "value": "#1d1d1b", "dark": "#e8e6e1" },
    { "path": "color.text.muted", "type": "color", "value": "#5e5c57", "dark": "#94a3b8" },
    { "path": "color.accent.collaboration", "type": "color", "value": "#0b6560", "dark": "#4dacb2" },
    { "path": "color.teal.soft", "type": "color", "value": "#ddf0ee", "dark": "#24413f" },
    { "path": "color.teal.line", "type": "color", "value": "#c2d9d7", "dark": "#355d59" },
    { "path": "color.orange", "type": "color", "value": "#a8410c", "dark": "#e07b45" },
    { "path": "color.accent.po", "type": "color", "value": "#5f3a9e", "dark": "#a98be0" },
    { "path": "color.po.soft", "type": "color", "value": "#ece6f6", "dark": "#33294a" },
    { "path": "color.focus", "type": "color", "value": "rgba(11, 101, 96, .45)", "dark": "rgba(77, 172, 178, .45)" },
    { "path": "font.display", "type": "typography", "value": { "fontFamily": "\"Outfit\", \"Noto Sans TC\", \"PingFang TC\", \"Microsoft JhengHei\", sans-serif" } },
    { "path": "font.body", "type": "typography", "value": { "fontFamily": "\"Geist\", \"Noto Sans TC\", \"PingFang TC\", \"Microsoft JhengHei\", sans-serif" } },
    { "path": "font.code", "type": "typography", "value": { "fontFamily": "\"IBM Plex Mono\", ui-monospace, SFMono-Regular, monospace" } },
    { "path": "radius.sm", "type": "dimension", "value": "4px" },
    { "path": "radius.lg", "type": "dimension", "value": "16px" },
    { "path": "radius.card", "type": "dimension", "value": "20px" },
    { "path": "radius.pill", "type": "dimension", "value": "14px" }
  ]
}
```

## Usage

Tokens live in the `@theme static` block of `src/styles/index.css`; the dark
overrides live in the `@media (prefers-color-scheme: dark)` block below it.
Edit that file directly and rebuild:

```bash
bun run build:css
```

The build writes a hashed bundle (`public/dist/style.<hash>.css`) and its
`manifest.json`, so consumers pick up the new stylesheet automatically.

## Button

All clickable buttons MUST include `cursor-pointer` (Tailwind) / `cursor: pointer` (CSS) so the pointer cursor is shown on hover. Disabled buttons use `cursor-not-allowed` (or `cursor: not-allowed`) instead.

| Token/Utility | Value |
|---|---|
| `cursor.pointer` | `pointer` |
| `cursor.not-allowed` | `not-allowed` (disabled state) |

Base button classes: `cursor-pointer` plus `border border-border rounded-sm px-2 py-0.5 text-xs`. Apply `disabled:cursor-not-allowed disabled:opacity-50` for disabled states.
