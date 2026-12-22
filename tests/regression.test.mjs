import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tuiEntryUrl = process.env.PI_TUI_DIR
	? pathToFileURL(path.join(process.env.PI_TUI_DIR, "dist/index.js")).href
	: import.meta.resolve("@earendil-works/pi-tui");
const { Markdown, ScrollView, Container } = await import(tuiEntryUrl);
const { renderLayoutFrame } = await import(new URL("./layout.js", tuiEntryUrl).href);
const textHighlight = (await import(pathToFileURL(path.join(root, "extensions/text-highlight.ts")).href)).default;

const identity = (s) => s;
const markdownTheme = {
	heading: identity,
	link: identity,
	linkUrl: identity,
	code: identity,
	codeBlock: identity,
	codeBlockBorder: identity,
	quote: identity,
	quoteBorder: identity,
	hr: identity,
	listBullet: identity,
	bold: identity,
	italic: identity,
	strikethrough: identity,
	underline: identity,
};
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

function setup(specs, initialEntries = []) {
	const container = new Container();
	const mds = [];
	for (const spec of specs) {
		const md = new Markdown(spec.raw, 1, 0, markdownTheme, spec.bg ? { bgColor: spec.bg } : undefined);
		container.addChild(md);
		mds.push(md);
	}
	const scroll = new ScrollView(container, { primary: true, follow: "end" });
	const frame = renderLayoutFrame(scroll, 100, 30, () => {});
	const handlers = {};
	const shortcuts = new Map();
	const commands = new Map();
	let appended = JSON.parse(JSON.stringify(initialEntries));
	let widgetFactory;

	const pi = {
		registerCommand(name, options) {
			commands.set(name, options);
		},
		registerShortcut(key, options) {
			shortcuts.set(key, options);
		},
		on(event, fn) {
			handlers[event] = fn;
		},
		appendEntry(customType, data) {
			appended.push({
				type: "custom",
				customType,
				data: JSON.parse(JSON.stringify(data)),
				timestamp: new Date().toISOString(),
			});
		},
		getThinkingLevel: () => "high",
	};
	textHighlight(pi);

	const scrollView = frame.primaryScrollView;
	let selectionText = "";
	let nextKey = "";
	const tui = {
		mode: "fullscreen",
		currentLayout: frame,
		selectionAnchor: { row: 0, col: 0, scrollView },
		selectionFocus: { row: 0, col: 1, scrollView },
		hasActiveSelection: () => true,
		getActiveSelectionText: () => selectionText,
		resetTextSelection() {},
		invalidate() {},
		requestRender() {},
	};
	const notes = [];
	const ctx = {
		mode: "tui",
		thinkingLevel: "high",
		sessionManager: { getBranch: () => appended },
		ui: {
			setWidget(_key, factory) {
				widgetFactory = factory;
			},
			setStatus() {},
			notify(message, kind) {
				notes.push([kind, message]);
			},
			async custom(factory) {
				return await new Promise((resolve) => {
					const component = factory(
						tui,
						{ getThinkingBorderColor: () => identity },
						{ matches: (data, id) => id === "tui.select.cancel" && data === "\x1b" },
						resolve,
					);
					component.render(100);
					component.handleInput(nextKey);
				});
			},
		},
	};

	handlers.session_start({}, ctx);
	widgetFactory(tui);

	return {
		mds,
		ctx,
		notes,
		commands,
		get appended() {
			return appended;
		},
		async act(text, r1, c1, r2, c2, key) {
			selectionText = text;
			nextKey = key;
			tui.selectionAnchor = { row: r1, col: c1, scrollView };
			tui.selectionFocus = { row: r2, col: c2, scrollView };
			await shortcuts.get("alt+h").handler(ctx);
		},
	};
}

test("select full line and erase a middle range", async () => {
	const e = setup([{ raw: "123456789" }]);
	await e.act("123456789", 0, 1, 0, 9, "2");
	let out = e.mds[0].render(100)[0];
	assert.match(out, / \x1b\[30;43m123456789\x1b\[39;49m/);

	await e.act("456", 0, 4, 0, 6, "1");
	out = e.mds[0].render(100)[0];
	assert.match(out, / \x1b\[30;43m123\x1b\[39;49m456\x1b\[30;43m789\x1b\[39;49m/);
});

test("overlapping paint replaces old color across whole new selection", async () => {
	const e = setup([{ raw: "123456789" }]);
	await e.act("345", 0, 3, 0, 5, "3");
	await e.act("12345", 0, 1, 0, 5, "4");
	const out = e.mds[0].render(100)[0];
	assert.match(out, / \x1b\[30;42m12345\x1b\[39;49m6789/);
});

test("highlights formatted Markdown without changing plain text", async () => {
	const raw = "**bold** and normal 123";
	const e = setup([{ raw }]);
	const before = e.mds[0].render(100)[0];
	const plainBefore = plain(before);
	const start = plainBefore.indexOf("bold");
	const end = plainBefore.indexOf("normal") + 5;

	await e.act("bold and normal", 0, start, 0, end, "2");
	const out = e.mds[0].render(100)[0];
	assert.equal(plain(out), plainBefore);
	assert.match(out, /\x1b\[30;43mbold and normal\x1b\[39;49m/);
});

test("restores existing message background after highlighted range", async () => {
	const blueBackground = (s) => `\x1b[44m${s}\x1b[49m`;
	const e = setup([{ raw: "123456789", bg: blueBackground }]);
	await e.act("456", 0, 4, 0, 6, "2");
	const out = e.mds[0].render(100)[0];
	assert.match(out, /\x1b\[44m 123\x1b\[30;43m456\x1b\[39;49m\x1b\[44m789/);
});

test("paints and erases selections spanning two Markdown blocks", async () => {
	const e = setup([{ raw: "AAAAAAAAAA" }, { raw: "BBBBBBBBBB" }]);
	await e.act("AAAAABBBB", 0, 6, 1, 4, "3");
	const out1 = e.mds[0].render(100)[0];
	const out2 = e.mds[1].render(100)[0];
	assert.match(out1, / AAAAA\x1b\[97;41mAAAAA/);
	assert.match(out2, /\x1b\[97;41m BBBB\x1b\[39;49mBBBBBB/);

	await e.act("AABBB", 0, 8, 1, 3, "1");
	const out1After = e.mds[0].render(100)[0];
	const out2After = e.mds[1].render(100)[0];
	assert.match(out1After, / AAAAA\x1b\[97;41mAA\x1b\[39;49mAAA/);
	assert.match(out2After, / BBB\x1b\[97;41mB\x1b\[39;49mBBBBBB/);
});

test("replays persisted highlight operations and is silent on success", async () => {
	const e = setup([{ raw: "123456789" }]);
	const initialNotes = e.notes.length;
	await e.act("345", 0, 3, 0, 5, "2");
	assert.equal(e.notes.length, initialNotes);

	const replayed = setup([{ raw: "123456789" }], e.appended);
	const out = replayed.mds[0].render(100)[0];
	assert.match(out, /\x1b\[30;43m345\x1b\[39;49m/);
});

test("warns when clearing without matching highlights", async () => {
	const e = setup([{ raw: "123456789" }]);
	await e.act("123", 0, 1, 0, 3, "1");
	assert.equal(e.notes.length, 1);
	assert.equal(e.notes[0][0], "warning");
	assert.match(e.notes[0][1], /^warning: /);
});
