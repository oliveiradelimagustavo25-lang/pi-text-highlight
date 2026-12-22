/**
 * Fullscreen transcript highlighter (display-only, local session entries).
 * Alt+H (or PI_HIGHLIGHT_SHORTCUT): 1 clear selection range, 2 yellow, 3 red, 4 green.
 * Intervals use rendered plain-text offsets per Markdown block; painting replaces
 * overlapping ranges, erasing subtracts the selected range, leaving the rest.
 */
import { createHash } from "node:crypto";
import { Markdown } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Highlight = { blockHash: string; start: number; end: number; color: string };
type LayoutPoint = { row: number; col: number; boundary?: boolean };
type LayoutBox = {
	component?: unknown;
	rect?: { x: number; y: number; width: number; height: number };
	children?: LayoutBox[];
	scrollView?: unknown;
};
type LayoutFrame = { root?: LayoutBox; primaryScrollView?: unknown };
type ComponentLike = {
	children?: ComponentLike[];
	text?: unknown;
	paddingX?: unknown;
	render?: (width: number) => readonly string[];
};
type SelectionTui = {
	mode?: string;
	hasActiveSelection?: () => boolean;
	getActiveSelectionText?: () => string | undefined;
	resetTextSelection?: () => void;
	invalidate?: () => void;
	requestRender?: () => void;
	selectionAnchor?: LayoutPoint;
	selectionFocus?: LayoutPoint;
	currentLayout?: LayoutFrame;
};
type BlockSelection = { blockHash: string; blockPlain: string; start: number; end: number };
type BlockInfo = { component: ComponentLike; lines: readonly string[]; top: number };

const ENTRY = "text-highlight-mark";
const STATUS_KEY = "text-highlight";
const WIDGET_KEY = "text-highlight-host";
const CLEAR_KEY = "1";
const GETTER_KEY = Symbol.for("pi-text-highlight/marks-getter/v1");
const PATCHED_KEY = Symbol.for("pi-text-highlight/markdown-patch/v1");
const COLORS = [
	{ key: "2", color: "yellow", label: "黄色", open: "\x1b[30;43m", close: "\x1b[39;49m" },
	{ key: "3", color: "red", label: "红色", open: "\x1b[97;41m", close: "\x1b[39;49m" },
	{ key: "4", color: "green", label: "绿色", open: "\x1b[30;42m", close: "\x1b[39;49m" },
] as const;
const STYLE_BY_COLOR = new Map(COLORS.map((c) => [c.color, c]));
const COLOR_BY_KEY = new Map(COLORS.map((c) => [c.key, c]));
const hashMd = (md: string) => createHash("sha256").update(md).digest("hex").slice(0, 24);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const ANSI = /(?:\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b_[^\x07]*(?:\x07|\x1b\\))/g;
const stripAnsi = (s: string) => s.replace(ANSI, "");

// --- Pure interval model ---------------------------------------------------

function subtract(list: readonly Highlight[], blockHash: string, start: number, end: number): { list: Highlight[]; changed: boolean } {
	const out: Highlight[] = [];
	let changed = false;
	for (const h of list) {
		if (h.blockHash !== blockHash || h.end <= start || h.start >= end) {
			out.push(h);
			continue;
		}
		changed = true;
		if (h.start < start) out.push({ ...h, end: start });
		if (h.end > end) out.push({ ...h, start: end });
	}
	return { list: out, changed };
}

function normalize(list: Highlight[]): Highlight[] {
	const sorted = [...list].sort((a, b) => a.blockHash.localeCompare(b.blockHash) || a.start - b.start || a.end - b.end);
	const out: Highlight[] = [];
	for (const h of sorted) {
		const prev = out[out.length - 1];
		if (prev && prev.blockHash === h.blockHash && prev.color === h.color && prev.end === h.start) prev.end = h.end;
		else out.push({ ...h });
	}
	return out;
}

function paintRange(list: readonly Highlight[], h: Highlight): Highlight[] {
	const next = [...subtract(list, h.blockHash, h.start, h.end).list, h];
	return normalize(next);
}

function eraseRange(list: readonly Highlight[], blockHash: string, start: number, end: number): { list: Highlight[]; changed: boolean } {
	const res = subtract(list, blockHash, start, end);
	return res.changed ? { list: normalize(res.list), changed: true } : res;
}

// --- Persistence replay ----------------------------------------------------

function readHighlights(ctx: ExtensionContext): Highlight[] {
	let list: Highlight[] = [];
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== ENTRY) continue;
		const d = entry.data as { op?: string; blockHash?: string; start?: number; end?: number; color?: string } | undefined;
		if (!d?.op) continue;
		if (d.op === "clear") list = [];
		else if (d.op === "paint" && d.blockHash && typeof d.start === "number" && typeof d.end === "number" && d.color && STYLE_BY_COLOR.has(d.color)) {
			list = paintRange(list, { blockHash: d.blockHash, start: d.start, end: d.end, color: d.color });
		} else if (d.op === "erase" && d.blockHash && typeof d.start === "number" && typeof d.end === "number") {
			list = eraseRange(list, d.blockHash, d.start, d.end).list;
		}
	}
	return list;
}

// --- Markdown rendering decoration ----------------------------------------

function updateSgr(state: { fg: string; bg: string }, code: string): void {
	if (!code.endsWith("m") || !code.startsWith("\x1b[")) return;
	const nums = code.slice(2, -1).split(";").map((n) => parseInt(n || "0", 10));
	for (let i = 0; i < nums.length; i += 1) {
		const n = nums[i];
		if (n === 0) {
			state.fg = "";
			state.bg = "";
		} else if ((n >= 30 && n <= 37) || (n >= 90 && n <= 97)) state.fg = `\x1b[${n}m`;
		else if (n === 39) state.fg = "";
		else if (n === 38) {
			let j = i + 1;
			if (nums[j] === 5) j += 2;
			else if (nums[j] === 2) j += 4;
			state.fg = `\x1b[${nums.slice(i, j + 1).join(";")}m`;
			i = j;
		} else if ((n >= 40 && n <= 47) || (n >= 100 && n <= 107)) state.bg = `\x1b[${n}m`;
		else if (n === 49) state.bg = "";
		else if (n === 48) {
			let j = i + 1;
			if (nums[j] === 5) j += 2;
			else if (nums[j] === 2) j += 4;
			state.bg = `\x1b[${nums.slice(i, j + 1).join(";")}m`;
			i = j;
		}
	}
}

function decorateLine(line: string, ranges: Array<{ from: number; to: number; open: string }>): string {
	const parts = line.split(/(\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b_[^\x07]*(?:\x07|\x1b\\))/);
	const state = { fg: "", bg: "" };
	let out = "";
	let plainIndex = 0;
	let rangeIdx = 0;
	let active: { from: number; to: number; open: string } | undefined;
	const close = () => {
		out += "\x1b[39;49m" + state.fg + state.bg;
		active = undefined;
	};
	for (let p = 0; p < parts.length; p += 1) {
		const part = parts[p];
		if (!part) continue;
		if (p % 2 === 1) {
			out += part;
			updateSgr(state, part);
			if (active && part.endsWith("m")) out += active.open;
			continue;
		}
		for (let i = 0; i < part.length; i += 1) {
			const pos = plainIndex + i;
			while (active && pos >= active.to) close();
			while (rangeIdx < ranges.length && pos >= ranges[rangeIdx].from && ranges[rangeIdx].from < ranges[rangeIdx].to) {
				if (active) close();
				active = ranges[rangeIdx];
				rangeIdx += 1;
				out += active.open;
			}
			if (active && pos >= active.to) close();
			out += part[i];
		}
		plainIndex += part.length;
	}
	if (active) close();
	return out;
}

function decorateLines(lines: readonly string[], marks: readonly Highlight[]): readonly string[] {
	if (!marks.length) return lines;
	const plainLines = lines.map(stripAnsi);
	const rangesByLine: Array<Array<{ from: number; to: number; open: string }>> = plainLines.map(() => []);
	let base = 0;
	for (let li = 0; li < plainLines.length; li += 1) {
		const len = plainLines[li].length;
		for (const h of marks) {
			const from = Math.max(h.start - base, 0);
			const to = Math.min(h.end - base, len);
			if (from < to) rangesByLine[li].push({ from, to, open: STYLE_BY_COLOR.get(h.color)!.open });
		}
		base += len + 1;
	}
	return lines.map((line, li) => (rangesByLine[li].length ? decorateLine(line, rangesByLine[li]) : line));
}

function installMarkdownPatch(): void {
	const proto = Markdown.prototype as any;
	if (proto[PATCHED_KEY]) return;
	const orig = proto.render;
	proto.render = function patchedRender(width: number) {
		const lines = orig.call(this, width);
		const getter = (globalThis as any)[GETTER_KEY] as (() => Highlight[]) | undefined;
		const marks = getter?.() ?? [];
		if (!marks.length || typeof this.text !== "string") return lines;
		const hash = hashMd(this.text);
		const block = marks.filter((h) => h.blockHash === hash);
		return block.length ? decorateLines(lines, block) : lines;
	};
	proto[PATCHED_KEY] = true;
}

// --- Selection coordinates -------------------------------------------------

function cellWidth(cp: number): number {
	if (cp === 0 || cp < 32 || (cp >= 0x300 && cp <= 0x36f)) return 0;
	if (
		(cp >= 0x1100 && cp <= 0x115f) ||
		(cp >= 0x2e80 && cp <= 0xa4cf) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe10 && cp <= 0xfe6f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f300 && cp <= 0x1f9ff) ||
		(cp >= 0x20000 && cp <= 0x3fffd)
	)
		return 2;
	return 1;
}

function colToIndex(line: string, col: number, includeCell: boolean): number {
	let cell = 0;
	let idx = 0;
	for (const ch of line) {
		const w = cellWidth(ch.codePointAt(0) ?? 0);
		const next = idx + ch.length;
		if (cell + w > col) return includeCell ? next : idx;
		if (cell >= col) return idx;
		cell += w;
		idx = next;
	}
	return idx;
}

function findScrollBox(box: LayoutBox | undefined, scrollView: unknown): LayoutBox | undefined {
	if (!box) return undefined;
	if (box.scrollView === scrollView) return box;
	for (const child of box.children ?? []) {
		const found = findScrollBox(child, scrollView);
		if (found) return found;
	}
	return undefined;
}

const isMd = (c: ComponentLike | undefined) =>
	!!c && typeof c.text === "string" && typeof c.paddingX === "number" && typeof c.render === "function";

function renderLines(c: ComponentLike, width: number): readonly string[] {
	try {
		const lines = c.render?.(width);
		return Array.isArray(lines) ? lines : [];
	} catch {
		return [];
	}
}

function collectBlocks(c: ComponentLike, width: number, top: number, out: BlockInfo[]): number {
	const own = renderLines(c, width);
	if (isMd(c)) {
		// Markdown is a leaf for our anchoring purposes.
		out.push({ component: c, lines: own, top });
		return own.length;
	}
	let offset = 0;
	for (const child of c.children ?? []) {
		const h = collectBlocks(child, width, top + offset, out);
		offset += h;
	}
	return own.length || offset;
}

function getSelectBlocks(tui: SelectionTui): BlockSelection[] {
	const a = tui.selectionAnchor;
	const f = tui.selectionFocus;
	const frame = tui.currentLayout;
	const root = frame?.root;
	if (!a || !f || !root) return [];
	const sv = frame?.primaryScrollView;
	if (!sv) return [];
	const scrollBox = findScrollBox(root, sv);
	const contentBox = scrollBox?.children?.[0];
	const doc = contentBox?.component as ComponentLike | undefined;
	if (!contentBox?.rect || !doc) return [];
	const first = a.row < f.row || (a.row === f.row && a.col <= f.col);
	const start = first ? a : f;
	const end = first ? f : a;
	const width = Math.max(1, Math.floor(contentBox.rect.width));
	const blocks: BlockInfo[] = [];
	collectBlocks(doc, width, 0, blocks);
	const out: BlockSelection[] = [];
	for (const b of blocks) {
		const plainLines = b.lines.map(stripAnsi);
		const h = plainLines.length;
		if (!h) continue;
		const top = b.top;
		const bottom = top + h - 1;
		if (end.row < top || start.row > bottom) continue;
		const sr = start.row < top ? 0 : start.row - top;
		const sc = start.row < top ? 0 : start.col;
		const er = end.row > bottom ? h - 1 : end.row - top;
		const ec = end.row > bottom ? (plainLines[er]?.length ?? 0) : end.col;
		const includeEnd = end.row > bottom || !end.boundary;
		if (sr < 0 || er < 0 || sr >= h || er >= h) continue;
		const offAt = (row: number, col: number, inc: boolean) => {
			let off = 0;
			for (let i = 0; i < row; i += 1) off += (plainLines[i]?.length ?? 0) + 1;
			return off + colToIndex(plainLines[row] ?? "", col, inc);
		};
		const from = offAt(sr, sc, false);
		const to = offAt(er, ec, includeEnd);
		if (to > from) out.push({ blockHash: hashMd(b.component.text as string), blockPlain: plainLines.join("\n"), start: from, end: to });
	}
	return out;
}

// --- Extension -------------------------------------------------------------

export default function textHighlight(pi: ExtensionAPI): void {
	let marks: Highlight[] = [];
	let activeTui: SelectionTui | undefined;
	(globalThis as any)[GETTER_KEY] = () => marks;
	installMarkdownPatch();

	const refresh = () => {
		try {
			activeTui?.invalidate?.();
			activeTui?.requestRender?.();
		} catch {}
	};

	const apply = (ctx: ExtensionContext, color?: string): number => {
		const selections = getSelectBlocks(activeTui!);
		let touched = 0;
		for (const sel of selections) {
			if (color) {
				const h: Highlight = { blockHash: sel.blockHash, start: sel.start, end: sel.end, color };
				marks = paintRange(marks, h);
				pi.appendEntry(ENTRY, { op: "paint", ...h });
				touched += 1;
			} else {
				const res = eraseRange(marks, sel.blockHash, sel.start, sel.end);
				if (res.changed) {
					marks = res.list;
					pi.appendEntry(ENTRY, { op: "erase", blockHash: sel.blockHash, start: sel.start, end: sel.end });
					touched += 1;
				}
			}
		}
		return touched;
	};

	const pick = async (ctx: ExtensionContext): Promise<void> => {
		if (ctx.mode !== "tui") return void ctx.ui.notify("warning: 仅支持交互式 TUI", "warning");
		const tui = activeTui;
		if (!tui || tui.mode !== "fullscreen" || typeof tui.hasActiveSelection !== "function")
			return void ctx.ui.notify("warning: 需要 fullscreen TUI 并用鼠标拖选文本", "warning");
		if (!tui.hasActiveSelection()) return void ctx.ui.notify("warning: 没有活动选区", "warning");
		const raw = tui.getActiveSelectionText?.();
		if (typeof raw !== "string" || !raw.trim()) return void ctx.ui.notify("warning: 选区为空或无法读取", "warning");
		if (!getSelectBlocks(tui).length) return void ctx.ui.notify("warning: 无法定位选区所在文本块", "warning");

		const choice = await ctx.ui.custom<string | undefined>(
			(_tui, theme, keybindings, done) => ({
				render: (width: number) => {
					const line = theme.getThinkingBorderColor(ctx.thinkingLevel ?? pi.getThinkingLevel())("─".repeat(Math.max(1, width)));
					const opts = ["1 清除", ...COLORS.map((c) => `${c.key} ${c.open}${c.label}${c.close}`), "Esc 取消"].join("  ");
					return [line, "点击相应数字键盘进行标注颜色", opts, line];
				},
				handleInput: (data: string) => {
					if (data === CLEAR_KEY || COLOR_BY_KEY.has(data)) done(data);
					else if (keybindings.matches(data, "tui.select.cancel")) done(undefined);
				},
				invalidate() {},
			}),
			{ blocked: { kind: "question", message: "选择高亮颜色" } },
		);
		if (!choice) return;
		if (choice === CLEAR_KEY) {
			if (!apply(ctx)) return void ctx.ui.notify("warning: 没有匹配到已高亮文本", "warning");
		} else {
			const color = COLOR_BY_KEY.get(choice);
			if (color) apply(ctx, color.color);
		}
		try {
			tui.resetTextSelection?.();
		} catch {}
		refresh();
	};

	pi.registerCommand("highlight", {
		description: "高亮当前选区；/highlight clear 清除全部",
		handler: async (args, ctx) => {
			try {
				if (args.trim().toLowerCase() === "clear") {
					marks = [];
					pi.appendEntry(ENTRY, { op: "clear" });
					refresh();
				} else await pick(ctx);
			} catch (e) {
				ctx.ui.notify(`error: ${errText(e)}`, "error");
			}
		},
	});
	pi.registerShortcut((process.env.PI_HIGHLIGHT_SHORTCUT || "alt+h") as any, {
		description: "高亮当前鼠标选区（text-highlight）",
		handler: async (ctx) => {
			try {
				await pick(ctx);
			} catch (e) {
				ctx.ui.notify(`error: ${errText(e)}`, "error");
			}
		},
	});
	pi.on("session_start", (_event, ctx) => {
		marks = readHighlights(ctx);
		activeTui = undefined;
		if (ctx.mode !== "tui") return;
		ctx.ui.setWidget(WIDGET_KEY, (tui) => {
			activeTui = tui as unknown as SelectionTui;
			return {
				render: () => [],
				invalidate() {},
				dispose() {
					if (activeTui === (tui as unknown as SelectionTui)) activeTui = undefined;
				},
			};
		});
		try {
			ctx.ui.setStatus(STATUS_KEY, undefined);
		} catch {}
	});
	pi.on("session_shutdown", (_event, ctx) => {
		activeTui = undefined;
		try {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
			ctx.ui.setStatus(STATUS_KEY, undefined);
		} catch {}
	});
}
