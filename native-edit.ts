import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { relative, resolve } from "node:path";
import { unwrapHashlineHeaderPath } from "@oh-my-pi/pi-coding-agent";
import { resolveToCwd } from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import { editInspect, EditSession, EditStore, type EditWriteRequest, hashlineStripPrefixes, structuredPatchHunks } from "@oh-my-pi/pi-natives";
import { fileLinkKeys, linkSections, type ReviewGroup } from "./review-plan";

export async function fileStamp(path: string) {
	try {
		const st = await lstat(path, { bigint: true });
		if (!st.isFile()) throw new Error(`Not a regular file: ${path}`);
		return `${st.dev}:${st.ino}:${st.mode}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

export async function assertUnchanged(paths: readonly string[], before: readonly (string | null)[]) {
	const after = await Promise.all(paths.map(fileStamp));
	if (before.some((stamp, i) => stamp !== after[i])) {
		throw new Error("A target file changed during review. No edit was applied; re-read it and propose a fresh edit.");
	}
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

interface FileSnapshot {
	stamp: string | null;
	oldText: string | null;
	newText: string | null;
}

async function snapshotFile(path: string): Promise<FileSnapshot> {
	const stamp = await fileStamp(path);
	const text = stamp === null ? null : utf8.decode(await readFile(path));
	if (text?.includes("\0")) throw new Error(`Not a text file: ${path}`);
	return { stamp, oldText: text, newText: text };
}

interface NativeProposal {
	groups: ReviewGroup[];
	stamps: Map<string, string | null>;
	restrict?: (selected: ReadonlySet<number>, approvedPaths: readonly string[]) => Promise<Record<string, unknown>>;
}

function renderGroup(cwd: string, paths: readonly string[], files: Map<string, FileSnapshot>, notes: readonly string[]): ReviewGroup {
	const sections = [...notes];
	for (const path of paths) {
		const { oldText, newText } = files.get(path)!;
		const name = JSON.stringify(relative(cwd, path));
		if (oldText === newText) {
			sections.push(`Rewrite ${name} (no text changes)`);
			continue;
		}
		const heading = `${oldText === null ? "Create" : newText === null ? "Delete" : "Update"} ${name}`;
		const hunks = structuredPatchHunks(oldText ?? "", newText ?? "", 3).map(hunk =>
			`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@\n${hunk.lines.join("\n")}`,
		);
		sections.push([heading, ...hunks].join("\n"));
	}
	return { paths, diff: `${sections.join("\n")}\n` };
}

export async function previewNativeWrite(cwd: string, input: Record<string, unknown>): Promise<NativeProposal> {
	const { path: rawPath, content } = input;
	if (typeof rawPath !== "string" || typeof content !== "string" || content.includes("\0") || !content.isWellFormed()) {
		throw new Error("A reviewable write needs an ordinary file path and literal UTF-8 text.");
	}
	const name = unwrapHashlineHeaderPath(rawPath);
	const suffix = process.platform === "win32" && /^[a-z]:[\\/]/i.test(name) ? name.slice(2) : name;
	if (!suffix || /[:\0]|[\\/]$/.test(suffix)) {
		throw new Error("Pre-apply write review supports ordinary files, not URLs, selectors, or archive entries.");
	}
	// Do not preview read projections that the native writer might strip using
	// its private snapshot history. A literal diff can represent that text.
	const lines = content.split("\n");
	const stripped = hashlineStripPrefixes(lines);
	if (lines.some(line => /^\s*\[[^#\r\n]+#[^ \t\r\n]*\]\s*$/.test(line)) ||
		lines.length !== stripped.length || lines.some((line, i) => line !== stripped[i])) {
		throw new Error("Write literal content without read-tool headers or line numbers, or use edit or review_patch.");
	}
	const path = resolve(resolveToCwd(name, cwd));
	const file = await snapshotFile(path);
	const old = file.oldText;
	let next = content;
	if (old && old[old.indexOf("\n") - 1] === "\r" && !next.includes("\r")) next = next.replaceAll("\n", "\r\n");
	if (old?.startsWith("\uFEFF") && next && !next.startsWith("\uFEFF")) next = `\uFEFF${next}`;
	file.newText = next;
	const notes = next.startsWith("#!") && !next.startsWith("#![")
		? ["The shebang also requests executable permission bits."] : [];
	await assertUnchanged([path], [file.stamp]);
	const group = renderGroup(cwd, [path], new Map([[path, file]]), notes);
	return { groups: [group], stamps: new Map([[path, file.stamp]]) };
}

function editArgs(input: Record<string, unknown>) {
	if (typeof input.old_string === "string") return { mode: "replace", args: input };
	if (Array.isArray(input.edits)) return { mode: "patch", args: input };
	const text = input.input ?? input._input;
	if (typeof text === "string") {
		const args = { input: text };
		if (/^(?:\[[^\r\n]+#[a-f\d]{4}\]|¶+[^\r\n]+#[a-f\d]{4})\s*$/im.test(text)) return { mode: "hashline", args };
		if (/^\*\*\* (?:Edit File:|Find(?: all)?\s*$)/m.test(text)) return { mode: "sloppy", args };
		if (/^\*\*\* (?:Add|Update|Delete) File:/m.test(text)) return { mode: "apply_patch", args };
	}
	throw new Error("Cannot review this edit format. Use a standard file edit or submit a text diff with review_patch.");
}

function inspectPaths(cwd: string, home: string, mode: string, json: string) {
	const inspected = editInspect(mode, json);
	const targets = new Set<string>();
	for (const path of [...inspected.paths, ...inspected.fileOps.flatMap(op => op.to === undefined ? [] : [op.to])]) {
		if (/^[a-z][a-z\d+.-]*:\//i.test(path) && !/^[a-z]:[\\/]/i.test(path)) {
			throw new Error("Pre-apply review supports ordinary file paths, not URL targets.");
		}
		targets.add(resolve(cwd, path.startsWith("~/") ? resolve(home, path.slice(2)) : path));
	}
	return [...targets];
}

// Capture the native writer requests, not just a diff of final text: a move or
// delete/recreate can have effects that two equal text snapshots do not show.
async function stageWrites(cwd: string, home: string, mode: string, json: string) {
	// The engine stages the complete batch before invoking its host writer. The
	// substitute writer only records intended bytes, and its store is disposable.
	const session = new EditSession(new EditStore(), {
		cwd, mode, homeDir: home, rawInput: false,
		allowFuzzy: false, fuzzyThreshold: 1, enforceSeenLines: false, maxColumns: 0,
		blockAutoGenerated: false, planActive: false, planWritableRoots: [], urlSchemes: [], urlAliasSchemes: [],
	});
	const writes: EditWriteRequest[] = [];
	try {
		session.setArgsJson(json);
		session.finish();
		const outcome = await session.apply({ lspFlush: false }, async (_error, request) => {
			if (request.op !== "delete" && request.content === undefined) {
				throw new Error(`The edit did not provide text for ${request.path}.`);
			}
			writes.push(request);
			return { written: request.op === "delete" ? "" : request.content! };
		});
		if (outcome.isError) throw new Error(outcome.text);
	} finally {
		session.close();
	}

	return writes;
}

function registerKeys(section: string) {
	const keys: string[] = [];
	for (const match of section.matchAll(/^[ \t]*(CUT|PUT)[ \t]+([^\r\n]*)/gim)) {
		const operand = match[2]!.trimEnd();
		const name = /[ \t]+@([a-z\d_-]+):?$/i.exec(operand)?.[1];
		const end = match.index + match[0].length;
		const body = section[end + (section[end] === "\r" ? 2 : 1)] === "+";
		if (match[1]!.toUpperCase() === "CUT" || name !== undefined || !operand.endsWith(":") || !body) {
			keys.push(`\0register:${name ?? ""}`);
		}
	}
	return keys;
}

async function splitNativeEdit(cwd: string, home: string, mode: string, input: string, stamps: ReadonlyMap<string, string | null>) {
	if (stamps.size < 2) return;
	const header = mode === "hashline" ? /^[ \t]*(?:\[[^\r\n]+#[a-f\d]{4}\]|¶+[^\r\n]+#[a-f\d]{4})[ \t]*\r?$/gim
		: mode === "apply_patch" ? /^\*\*\* (?:Add|Update|Delete) File: /gm
		: mode === "sloppy" ? /^[ \t]*\*\*\*[ \t]+(?:Edit|Update)[ \t]+File:/gim : undefined;
	if (!header) return;
	const offsets = Array.from(input.matchAll(header), match => match.index);
	if (offsets.length < 2) return;
	const last = offsets.at(-1)!;
	const end = /^[ \t]*\[?\*\*\*[ \t]+End[ \t]+Patch\b/im.exec(input.slice(last));
	const tail = end ? last + end.index : input.length;
	const prefix = input.slice(0, offsets[0]);
	const suffix = input.slice(tail);
	const sections = offsets.map((offset, i) => input.slice(offset, offsets[i + 1] ?? tail));
	const sectionPaths = sections.map(section => inspectPaths(cwd, home, mode, JSON.stringify({ input: prefix + section + suffix })));
	if (sectionPaths.some(paths => !paths.length || paths.some(path => !stamps.has(path)))) return;
	const keys = await fileLinkKeys(stamps);
	const groups = linkSections(sectionPaths.map((paths, i) => [
		...paths.map(path => keys.get(path)!),
		...(mode === "hashline" ? registerKeys(sections[i]!) : []),
	]));
	const byPath = new Map<string, number>();
	for (const [i, paths] of sectionPaths.entries()) {
		for (const path of paths) byPath.set(path, groups[i]!);
	}
	if (byPath.size !== stamps.size) return;
	return { prefix, suffix, sections, groups, byPath };
}

export async function previewNativeEdit(cwd: string, input: Record<string, unknown>): Promise<NativeProposal> {
	const { mode, args } = editArgs(input);
	const json = JSON.stringify(args);
	const home = homedir();
	const paths = inspectPaths(cwd, home, mode, json);
	if (!paths.length) throw new Error("The edit names no files to review.");
	const snapshots = await Promise.all(paths.map(snapshotFile));
	const files = new Map(paths.map((path, i) => [path, snapshots[i]!]));
	const stamps = new Map(paths.map((path, i) => [path, snapshots[i]!.stamp]));
	const writes = await stageWrites(cwd, home, mode, json);
	if (!writes.length) throw new Error("No file changes to review.");
	await assertUnchanged(paths, [...stamps.values()]);

	const candidate = typeof args.input === "string" ? await splitNativeEdit(cwd, home, mode, args.input, stamps) : undefined;
	const plan = candidate && writes.every(write => !write.moveTo || candidate.byPath.get(write.path) === candidate.byPath.get(write.moveTo))
		? candidate : undefined;
	const groupedPaths: string[][] = [];
	for (const path of paths) (groupedPaths[plan?.byPath.get(path) ?? 0] ??= []).push(path);
	const notes: string[][] = [];
	for (const write of writes) {
		const source = files.get(write.path);
		if (!source) throw new Error(`The edit resolved to an unexpected path: ${write.path}. Re-read it using its ordinary file path.`);
		if (write.moveTo) {
			const destination = files.get(write.moveTo);
			if (!destination) throw new Error(`The edit resolved to an unexpected move destination: ${write.moveTo}`);
			destination.newText = write.content!;
			source.newText = null;
			const group = plan?.byPath.get(write.path) ?? 0;
			(notes[group] ??= []).push(`Move ${JSON.stringify(relative(cwd, write.path))} to ${JSON.stringify(relative(cwd, write.moveTo))}`);
		} else {
			source.newText = write.content ?? null;
		}
	}
	const groups = groupedPaths.map((members, i) => renderGroup(cwd, members, files, notes[i] ?? []));
	if (!plan || groups.length < 2) return { groups, stamps };

	return {
		groups, stamps,
		async restrict(selected, approvedPaths) {
			const parts = plan.sections.filter((_, i) => selected.has(plan.groups[i]!));
			const revised = { input: plan.prefix + parts.join("") + plan.suffix };
			const effective = JSON.stringify(revised);
			const allowed = new Set(approvedPaths);
			const targets = inspectPaths(cwd, home, mode, effective);
			const mismatch = "The selected files cannot be separated without changing the reviewed edit. No files changed.";
			if (targets.length !== allowed.size || targets.some(path => !allowed.has(path))) throw new Error(mismatch);
			const expected = writes.filter(write => allowed.has(write.path));
			const actual = await stageWrites(cwd, home, mode, effective);
			if (actual.length !== expected.length || actual.some((write, i) => {
				const before = expected[i]!;
				return write.op !== before.op || write.path !== before.path || write.moveTo !== before.moveTo || write.content !== before.content;
			})) throw new Error(mismatch);
			return revised;
		},
	};
}
