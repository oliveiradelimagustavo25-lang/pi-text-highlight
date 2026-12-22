# pi-text-highlight

Display-only text highlighting for the Pi fullscreen TUI. Select text with the mouse, press `Alt+H`, and pick a color or erase the selection range. Highlights are stored in session entries and never enter the model context.

## Features

- Mouse selection + `Alt+H` (or `/highlight`) opens a compact color menu.
- `1` clears the highlighted intervals covered by the selection.
- `2` yellow, `3` red, `4` green.
- Interval-based model: painting replaces overlapping ranges; clearing subtracts only the selected range and preserves the remaining parts.
- Works with Markdown formatting and selections spanning multiple Markdown blocks.
- Preserves Pi's existing foreground/background ANSI styles after highlighted regions.
- Silent on success; only yellow `warning:` and red `error:` notifications are shown.
- No extra runtime dependencies and no model-context changes.

## Requirements

- Pi `1.10.x` tested; regression tests pass with `@earendil-works/pi-tui` `1.10.0` and `1.11.0`. Uses Pi TUI internals, so newer Pi versions may require updates.
- Fullscreen TUI mode.
- Node.js `>=22.19.0` (for local development/tests).

## Install

After publishing to npm:

```bash
pi install npm:pi-text-highlight@1.0.0
```

From a checkout:

```bash
pi install ./pi-text-highlight
```

Or from GitHub (replace `OWNER` with the repository owner):

```bash
pi install git:github.com/OWNER/pi-text-highlight@v1.0.0
```

Reload Pi with `/reload` or restart it, then select text in the transcript and press `Alt+H`.

## Usage

1. Drag-select transcript text with the mouse.
2. Press `Alt+H` (or run `/highlight`).
3. Choose:
   - `1` — clear the range
   - `2` — yellow
   - `3` — red
   - `4` — green
   - `Esc` — cancel

Clear all highlights in the current session:

```text
/highlight clear
```

Override the shortcut with an environment variable:

```bash
PI_HIGHLIGHT_SHORTCUT=ctrl+alt+h pi
```

## Behavior

Highlights are stored per Markdown block as `[start, end)` ranges in rendered plain-text coordinates:

```ts
type Highlight = {
  blockHash: string;
  start: number;
  end: number;
  color: "yellow" | "red" | "green";
};
```

- Painting a range first subtracts overlapping old ranges, keeps non-overlapping residues, and inserts the new range.
- Clearing a range subtracts it from existing ranges, preserving both left and right remainders.
- Rendering wraps after Markdown rendering, so formatted text such as `**bold**` stays aligned with the visible coordinates.
- Existing session entries are replayed on session start, so highlights survive session reloads.

## Known limitations

- Fullscreen TUI only; selections must be read through Pi's TUI selection state.
- Relies on Pi TUI internal interfaces (`currentLayout`, selection anchor/focus, component tree, and `Markdown.prototype.render`). A Pi upgrade may break highlighting; please report compatibility issues with your Pi version.
- Coordinates are based on the current rendered width. Resizing the terminal can move wrapped text and make old ranges drift.
- Two Markdown blocks with identical raw content share the same `blockHash` and therefore show matching ranges.
- Highlights apply to Markdown text in user/assistant messages; non-Markdown components are ignored.

## Development

```bash
npm install
npm run check
npm test
```

The regression tests use the real `@earendil-works/pi-tui` renderer and layout frame to cover overlapping paint, partial erase, Markdown formatting, background style restoration, cross-block selections, session replay, and warning behavior.

## License

MIT — see [LICENSE](LICENSE).
