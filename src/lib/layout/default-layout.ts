import type { LayoutDocument } from "./types";

/**
 * The built-in default interface: today's screens expressed as data.
 *
 * One tree for every width (Q6). Responsive rules do the PC/mobile work:
 * the nav is a fixed rail on wide screens (drawn by the shell, so the layout
 * block is hidden there until the engine owns the shell) and a scrolling row
 * on narrow ones, exactly like SideNav itself.
 *
 * The `page` stack holds one child per screen; a stack shows one child at a
 * time, and which one is a routing decision the shell makes. In the preview
 * the session screen is first, so it is what shows.
 *
 * Migration note (Q5): this layout mirrors today's pages but the old
 * hardcoded tree stays the source of truth until a visual diff passes.
 */
export const defaultLayout: LayoutDocument = {
  name: "default",
  version: 1,
  root: {
    id: "app",
    type: "row",
    children: [
      {
        id: "side-nav",
        type: "block",
        size: { px: 112 },
        content: { mod: "side-nav", props: { pathname: "/my/sessions" } },
        // The real rail is fixed and drawn by the shell today; the block is
        // for screens where the engine owns the shell.
        hidden: true,
        responsive: [{ from: "lg", hidden: false }],
      },
      {
        id: "main",
        type: "column",
        size: { weight: 1 },
        children: [
          {
            id: "page",
            type: "stack",
            size: { weight: 1 },
            children: [
              // --- /my/session/<name> ---
              {
                id: "session-screen",
                type: "column",
                children: [
                  {
                    id: "session-chrome",
                    type: "row",
                    children: [
                      {
                        id: "session-avatar",
                        type: "block",
                        content: { mod: "session-avatar", props: { hero: "Peter", status: "busy" } },
                      },
                      {
                        id: "session-header",
                        type: "block",
                        size: { weight: 1 },
                        content: {
                          mod: "session-header",
                          props: { hero: "Peter", branch: "main", cwd: "/Volumes/GoldenSnake/git/use-code-cli" },
                        },
                      },
                    ],
                  },
                  {
                    id: "context-bar",
                    type: "block",
                    content: { mod: "context-bar", props: { teaser: "The pinned message that scrolled past", index: 0, open: false } },
                  },
                  {
                    id: "session-transcript",
                    type: "block",
                    size: { weight: 1 },
                    content: { mod: "placeholder", props: { text: "Session transcript" } },
                    divider: true,
                  },
                  {
                    id: "session-controls",
                    type: "column",
                    divider: true,
                    children: [
                      {
                        id: "session-switcher",
                        type: "block",
                        content: {
                          mod: "session-switcher",
                          props: {
                            chips: [
                              { name: "use-code-cli", status: "busy" },
                              { name: "other-session", status: "idle" },
                            ],
                          },
                        },
                      },
                      {
                        id: "session-state-row",
                        type: "row",
                        children: [
                          {
                            id: "statusbar",
                            type: "block",
                            size: { weight: 1 },
                            content: { mod: "statusbar", props: { state: "online · busy", waiting: "Waiting for you to approve a tool" } },
                          },
                        ],
                      },
                      {
                        id: "composer",
                        type: "block",
                        content: { mod: "composer", props: {} },
                      },
                    ],
                  },
                ],
              },
              // --- /my/sessions ---
              {
                id: "sessions-screen",
                type: "column",
                children: [
                  {
                    id: "sessions-list",
                    type: "block",
                    size: { weight: 1 },
                    content: {
                      mod: "sessions-list",
                      props: {
                        heading: "Sessions",
                        sessions: [
                          {
                            name: "use-code-cli",
                            status: "busy",
                            cwd: "/Volumes/GoldenSnake/git/use-code-cli",
                            lastPrompt: "Task: mod-ui phase 4, part 1",
                          },
                          { name: "other-session", status: "idle", cwd: "/tmp/example" },
                        ],
                      },
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  },
};

/** Which stack child shows each screen (the `page` stack's routing). */
export const SCREEN_INDEX: Record<string, number> = {
  session: 0,
  sessions: 1,
};
