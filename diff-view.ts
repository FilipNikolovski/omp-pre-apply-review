import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { type KeyEvent, signal as uiSignal, UiNode } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { padTo, truncate, truncateMiddle, visibleWidth, wrap, wrapChars } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { ReviewGroup } from "./review-plan";

const lineStyles = {
	file: "accent strong selectedBg",
	hunk: "accent strong",
	meta: "muted",
	" ": "text",
	"+": "ins",
	"-": "del",
} as const;

interface DiffLine {
	group: number;
	kind: keyof typeof lineStyles;
	text: string;
	before?: number;
	after?: number;
}

interface VisualRow {
	line: number;
	text: string;
}

function terminalText(text: string) {
	// Make terminal controls and invisible formatting visible, never executable.
	return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ch =>
		ch === "\t" ? "\\t" : `\\u{${ch.codePointAt(0)!.toString(16)}}`,
	);
}

function parseDiff(groups: readonly ReviewGroup[]) {
	const lines: DiffLine[] = [];
	const files: number[] = [];
	const hunks: number[] = [];
	let added = 0;
	let removed = 0;
	let maxLine = 0;
	for (const [group, { diff }] of groups.entries()) {
		let oldLine = 0;
		let newLine = 0;
		let oldLeft = 0;
		let newLeft = 0;
		for (const raw of diff.replace(/\n$/, "").split("\n")) {
			let kind: DiffLine["kind"] = "meta";
			let text = raw;
			let before: number | undefined;
			let after: number | undefined;
			const gitFile = raw.startsWith("diff --git ");
			const range = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
			if (gitFile || /^(?:Create|Delete|Update|Rewrite) "/.test(raw)) {
				kind = "file";
				files.push(lines.length);
				oldLeft = newLeft = 0;
				if (gitFile) {
					const names = raw.slice("diff --git ".length);
					const samePath = /^(?:a\/(.+) b\/\1|"a\/(.+)" "b\/\2")$/.exec(names);
					text = samePath?.[1] ?? samePath?.[2] ?? names;
				}
			} else if (range) {
				kind = "hunk";
				hunks.push(lines.length);
				oldLine = Number(range[1]);
				newLine = Number(range[3]);
				oldLeft = Number(range[2] ?? 1);
				newLeft = Number(range[4] ?? 1);
			} else if (raw[0] === "+" && newLeft > 0) {
				kind = "+";
				after = newLine++;
				newLeft--;
				added++;
				text = raw.slice(1);
			} else if (raw[0] === "-" && oldLeft > 0) {
				kind = "-";
				before = oldLine++;
				oldLeft--;
				removed++;
				text = raw.slice(1);
			} else if ((raw[0] === " " || raw === "") && oldLeft > 0 && newLeft > 0) {
				kind = " ";
				before = oldLine++;
				after = newLine++;
				oldLeft--;
				newLeft--;
				text = raw.slice(1);
			}
			maxLine = Math.max(maxLine, before ?? 0, after ?? 0);
			lines.push({ group, kind, text: terminalText(text), before, after });
		}
	}
	return { lines, files, hunks, added, removed, digits: String(maxLine).length };
}

function layoutBody(lines: readonly DiffLine[], digits: number, width: number, theme: Theme) {
	const rows: VisualRow[] = [];
	const starts: number[] = [];
	const gutterWidth = width >= 2 * digits + 18 ? 2 * digits + 4 : 0;
	const vertical = theme.symbols.box.vertical;
	const continued = theme.symbols.preset === "ascii" ? ">" : "↳";
	for (const [line, { kind, text, before, after }] of lines.entries()) {
		starts.push(rows.length);
		const numbered = before !== undefined || after !== undefined;
		const columns = width - (kind === "file" ? 4 : 2) - (numbered ? gutterWidth : 0);
		const parts = visibleWidth(text) <= columns ? [text] : wrapChars(text, columns);
		for (const [part, content] of parts.entries()) {
			let gutter = "";
			if (numbered && gutterWidth) {
				const left = (part === 0 ? String(before ?? "") : "").padStart(digits);
				const right = (part === 0 ? String(after ?? "") : "").padStart(digits);
				gutter = theme.fg("dim", `${left} ${right} ${vertical} `);
			}
			const mark = part > 0 ? continued : numbered ? kind : " ";
			const body = `${mark} ${content}`;
			rows.push({ line, text: kind === "file" ? content : gutter + theme.style(lineStyles[kind], body) });
		}
	}
	starts.push(rows.length);
	return { rows, starts };
}

export function review(ctx: ExtensionContext, root: string, groups: readonly ReviewGroup[], signal?: AbortSignal) {
	const { lines, files, hunks, added, removed, digits } = parseDiff(groups);
	const pathCount = groups.reduce((count, group) => count + group.paths.length, 0);
	const location = terminalText(root);
	const title = `Pre-apply review · ${pathCount} ${pathCount === 1 ? "path" : "paths"}`;
	const counts = `+${added}  -${removed}`;
	const navigation = [
		"↑↓/wheel Scroll",
		...(hunks.length > 1 ? ["n/p Hunk"] : []),
		...(files.length > 1 ? ["←/→ File"] : []),
		"PgUp/PgDn Page",
		"Home/End Ends",
	].join("  ·  ");

	return ctx.ui.custom<ReadonlySet<number> | null>((ui, theme, _keys, done) => {
		// Keep a logical position, not a screen row, when a resize rewraps the diff.
		const anchor = uiSignal({ line: 0, part: 0 });
		const confirming = uiSignal(false);
		const included = uiSignal<ReadonlySet<number>>(new Set(groups.keys()));
		let widthUsed = 0;
		let page = 0;
		let rows: VisualRow[] = [];
		let starts: number[] = [];

		function currentRow() {
			const { line, part } = anchor();
			return Math.min(starts[line]! + part, starts[line + 1]! - 1);
		}

		function goTo(row: number) {
			const target = rows[row];
			if (target) anchor.set({ line: target.line, part: row - starts[target.line]! });
		}

		function scroll(step: number) {
			if (page === 0) return;
			const start = currentRow();
			// Jumps can pin the last hunk to the top even if less than a page remains.
			const end = Math.max(start, rows.length - page);
			const next = Math.max(0, Math.min(end, start + step));
			if (next !== start) goTo(next);
		}

		function jump(markers: readonly number[], direction: 1 | -1) {
			const start = currentRow();
			const target = direction === 1
				? markers.find(line => starts[line]! > start)
				: markers.findLast(line => starts[line]! < start);
			if (target !== undefined) goTo(starts[target]!);
		}

		return new UiNode("canvas", {
			paint(width: number) {
				const height = ui.size().rows;
				if (width < 16 || height < 6) {
					page = 0;
					return ["Resize to review", "Esc to deny"].slice(0, height).map(text => theme.fg("warning", truncate(text, width)));
				}
				if (width !== widthUsed) {
					widthUsed = width;
					({ rows, starts } = layoutBody(lines, digits, width, theme));
				}

				const compact = height < 8;
				const divider = height >= 12 ? theme.fg("border", theme.symbols.box.horizontal.repeat(width)) : "";
				const rootWidth = width - visibleWidth(title) - visibleWidth(counts) - 5;
				const top = theme.style("accent strong", truncate(title, width));
				const name = rootWidth > 7 ? top + theme.fg("muted", ` · ${truncateMiddle(location, rootWidth)}`) : top;
				const header = [visibleWidth(name) + visibleWidth(counts) + 2 <= width
					? padTo(name, width - visibleWidth(counts)) + theme.style("ins", `+${added}`) + "  " + theme.style("del", `-${removed}`)
					: name];
				const selection = included();
				const { line } = anchor();
				const group = lines[line]!.group;
				const current = files.findLastIndex(start => start <= line && lines[start]!.group === group);
				const file = current >= 0 ? current : files.findIndex(start => lines[start]!.group === group);
				const fileStart = files[file];
				const hunk = hunks.findLastIndex(start => start <= line);
				const section = hunk >= 0 && hunks[hunk]! >= (fileStart ?? 0) ? `Hunk ${hunk + 1}/${hunks.length}`
					: hunks.length ? `${hunks.length} ${hunks.length === 1 ? "hunk" : "hunks"}` : "Metadata";
				const checked = selection.has(group) ? "[x]" : "[ ]";
				const linked = groups[group]!.paths.length;
				const grouping = linked > 1 ? ` · ${linked} linked paths` : "";
				const position = fileStart === undefined ? section : `File ${file + 1}/${files.length} · ${section}`;
				const prefix = compact ? `${checked} ` : `${checked} ${position}${grouping}  `;
				const fileName = fileStart === undefined ? location : lines[fileStart]!.text;
				header.push(theme.fg("muted", truncate(prefix, width)) + theme.fg("text", truncateMiddle(fileName, width - visibleWidth(prefix))));
				if (divider) header.push(divider);

				const isConfirming = confirming();
				let selectedPaths = 0;
				for (const i of selection) selectedPaths += groups[i]!.paths.length;
				const count = `${selectedPaths}/${pathCount}`;
				const choices = selectedPaths ? `a Approve ${count}…` : "None selected";
				const actions = wrap(isConfirming ? `Enter Apply ${count} · Esc Deny all` : `Space Toggle file · ${choices} · Esc Deny all`, width);
				const available = height - header.length - actions.length - (compact ? 0 : 1) - (divider ? 1 : 0);
				const hintRows = Math.max(0, Math.min(available - 1, height >= 16 ? 3 : height >= 10 ? 2 : 1));
				const hints = compact || !hintRows ? [] : wrap(navigation, width).slice(0, hintRows);
				page = Math.max(0, available - hints.length);
				if (!page) return [theme.fg("warning", truncate("Resize to review", width)), theme.fg("muted", "Esc to deny")];
				const start = currentRow();
				for (let i = start; i < start + page; i++) {
					const row = rows[i];
					const entry = row && lines[row.line]!;
					if (entry?.kind === "file") {
						const checked = selection.has(entry.group);
						const mark = i === starts[row.line] ? (checked ? "[x] " : "[ ] ") : "    ";
						header.push(theme.style(checked ? lineStyles.file : "muted selectedBg", padTo(mark + row.text, width)));
					} else {
						header.push(row?.text ?? "");
					}
				}

				if (divider) header.push(divider);
				if (!compact) header.push(theme.fg("muted", truncate(`Rows ${start + 1}–${Math.min(start + page, rows.length)} / ${rows.length}`, width)));
				for (const hint of hints) header.push(theme.fg("muted", hint));
				for (const action of actions) header.push(theme.style(isConfirming ? "warning strong" : "text strong", action));
				return header;
			},
			onKey(key: KeyEvent) {
				if (key.kind === "release" || key.afterPaste) return true;
				if (key.id === "d" || key.id === "escape" || key.id === "ctrl+c") {
					done(null);
					return true;
				}
				if (page === 0) return true;
				switch (key.id) {
					case "enter":
						if (key.kind === "press" && confirming() && included().size) done(included());
						break;
					case "a":
						if (key.kind === "press" && included().size) confirming.set(true);
						break;
					case "space":
						if (key.kind === "press") {
							const group = lines[anchor().line]!.group;
							const next = new Set(included());
							if (!next.delete(group)) next.add(group);
							confirming.set(false);
							included.set(next);
						}
						break;
					case "up": scroll(-1); break;
					case "down": scroll(1); break;
					case "pageUp": scroll(-Math.max(1, page - 1)); break;
					case "pageDown": scroll(Math.max(1, page - 1)); break;
					case "home": goTo(0); break;
					case "end": goTo(Math.max(0, rows.length - page)); break;
					case "p": jump(hunks, -1); break;
					case "n": jump(hunks, 1); break;
					case "left": jump(files, -1); break;
					case "right": jump(files, 1); break;
				}
				return true;
			},
			onMouse(event: MouseEvent) {
				if (event.action !== "press" || (event.button !== "wheel-up" && event.button !== "wheel-down")) return false;
				scroll(event.button === "wheel-up" ? -3 : 3);
				return true;
			},
			onPaste: () => true,
		});
	}, { overlay: true, fullscreen: true, mouse: "click", signal });
}
