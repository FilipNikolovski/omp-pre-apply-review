import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { review } from "./diff-view";
import { assertUnchanged, fileStamp, previewNativeEdit, previewNativeWrite } from "./native-edit";
import { fileLinkKeys, linkSections, type ReviewGroup } from "./review-plan";

const nativeWrites: Record<string, true> = {
	apply_patch: true,
	edit: true,
	write: true,
};
const reviewModeTools: Record<string, true> = {
	...nativeWrites,
	ask: true,
	ast_grep: true,
	find: true,
	glob: true,
	grep: true,
	read: true,
	// OMP handles Auto-QA consent; this tool cannot edit worktree files.
	report_issue: true,
	todo: true,
	review_patch: true,
	web_search: true,
};
const blockedWrites: Record<string, true> = {
	ast_edit: true,
	delete: true,
	move: true,
	resolve: true,
};

const applyArgs = ["apply", "--no-ignore-whitespace", "--whitespace=nowarn"];

async function git(cwd: string, args: string[], signal?: AbortSignal, input?: Blob) {
	signal?.throwIfAborted();
	const child = Bun.spawn(["git", ...args], {
		cwd,
		env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
		stdin: input ?? "ignore",
		stdout: "pipe",
		stderr: "pipe",
		signal,
	});
	const [output, errors, code] = await Promise.all([
		new Response(child.stdout).arrayBuffer(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	signal?.throwIfAborted();
	if (code !== 0) throw new Error(`git ${args[0]}: ${errors.trim() || `exit ${code}`}`);
	return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(output);
}

async function patchTargets(root: string, input: Blob, signal?: AbortSignal) {
	// Git names a patch's final path in numstat. --reverse swaps the ends and
	// reports sections in reverse order, so pairing preserves moves and copies.
	const readTargets = async (reverse: boolean) => {
		const output = await git(root, [...applyArgs, "--numstat", "-z", ...(reverse ? ["--reverse"] : []), "-"], signal, input);
		const paths: string[] = [];
		for (const line of output.split("\0")) {
			if (!line) continue;
			const fields = /^(\d+)\t(\d+)\t([\s\S]+)$/.exec(line);
			if (!fields) throw new Error("Only text patches can be reviewed; binary changes are not supported.");
			const path = resolve(root, fields[3]!);
			const rel = relative(root, path);
			if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
				throw new Error("All patch paths must be inside the Git worktree.");
			}
			paths.push(path);
		}
		return paths;
	};
	const [forward, reverse] = await Promise.all([readTargets(false), readTargets(true)]);
	if (!forward.length || forward.length !== reverse.length) throw new Error("Cannot determine the patch's file sections.");
	reverse.reverse();
	return forward.map((path, i) => path === reverse[i] ? [path] : [reverse[i]!, path]);
}

async function planGitPatch(root: string, patch: string, signal?: AbortSignal) {
	const input = new Blob([patch]);
	const offsets = Array.from(patch.matchAll(/^diff --git /gm), match => match.index);
	const sections = offsets.map((start, i) => patch.slice(start, offsets[i + 1]));
	const targets = await patchTargets(root, input, signal);
	if (sections.length !== targets.length) throw new Error("Expected one Git diff header per file section.");
	const paths = [...new Set(targets.flat())];
	const stamps = new Map(await Promise.all(paths.map(async path => [path, await fileStamp(path)] as const)));
	const keys = await fileLinkKeys(stamps);
	const groupIds = linkSections(targets.map(paths => paths.map(path => keys.get(path)!)));
	const grouped: { paths: Set<string>; sections: string[] }[] = [];
	for (const [i, section] of sections.entries()) {
		const group = grouped[groupIds[i]!] ??= { paths: new Set(), sections: [] };
		for (const path of targets[i]!) group.paths.add(path);
		group.sections.push(section);
	}
	const groups: ReviewGroup[] = grouped.map(group => ({ paths: [...group.paths], diff: group.sections.join("") }));
	return { groups, stamps, sections, groupIds, input };
}

function selectedTargets(groups: readonly ReviewGroup[], selected: ReadonlySet<number>, before: ReadonlyMap<string, string | null>) {
	const paths: string[] = [];
	const stamps: (string | null)[] = [];
	const denied: string[] = [];
	for (const [i, group] of groups.entries()) {
		for (const path of group.paths) {
			if (selected.has(i)) {
				paths.push(path);
				stamps.push(before.get(path)!);
			} else {
				denied.push(path);
			}
		}
	}
	return { paths, stamps, denied };
}

function excludedNotice(root: string, paths: readonly string[]) {
	const names = paths.map(path => JSON.stringify(relative(root, path))).join(", ");
	return `Not approved: ${names}. Do not retry excluded changes unless the user explicitly asks.`;
}

export default function preApplyReview(pi: ExtensionAPI) {
	let pending = false;
	const excludedByCall = new Map<string, string>();
	const formatOnWrite = lookup("lsp.formatOnWrite");
	const autoRepair = lookup("edit.autoRepair.enabled");
	pi.registerFlag("review-allow-exec", {
		type: "boolean",
		default: false,
		description: "Allow agent tools whose writes cannot be previewed, such as bash and eval",
	});

	pi.on("session_start", async () => {
		if (pi.getFlag("review-allow-exec") !== true) {
			await pi.setActiveTools(pi.getAllTools().map(tool => tool.name).filter(name => Object.hasOwn(reviewModeTools, name)));
		}
	});
	pi.on("tool_result", event => {
		const note = excludedByCall.get(event.toolCallId);
		if (note === undefined) return;
		excludedByCall.delete(event.toolCallId);
		return { content: [...event.content, { type: "text", text: note }] };
	});
	pi.on("agent_end", () => {
		excludedByCall.clear();
	});
	pi.on("tool_call", async (event, ctx) => {
		if (Object.hasOwn(nativeWrites, event.toolName)) {
			if (ctx.mode !== "tui" || !ctx.hasUI) {
				return { block: true, reason: "Pre-apply edit review requires an interactive OMP terminal." };
			}
			if (pending) return { block: true, reason: "A patch review is already pending. Submit one batch at a time." };
			pending = true;
			try {
				const isWrite = event.toolName === "write";
				if (formatOnWrite?.get(pi.pi.settings) === true || (!isWrite && autoRepair?.get(pi.pi.settings) === true)) {
					throw new Error("Automatic formatting or edit repair can change the approved diff. Disable it or submit the exact final diff with review_patch.");
				}
				const preview = isWrite ? previewNativeWrite : previewNativeEdit;
				const proposal = await preview(ctx.cwd, event.input);
				const selected = await review(ctx, ctx.cwd, proposal.groups);
				if (!selected) {
					return { block: true, reason: "Edit denied. No files changed. Do not apply this proposal another way." };
				}
				const { paths, stamps, denied } = selectedTargets(proposal.groups, selected, proposal.stamps);
				await assertUnchanged(paths, stamps);
				if (denied.length) {
					if (!proposal.restrict) throw new Error("This edit cannot be separated into independent changes. No files changed.");
					const input = await proposal.restrict(selected, paths);
					await assertUnchanged(paths, stamps);
					excludedByCall.set(event.toolCallId, excludedNotice(ctx.cwd, denied));
					return {
						input,
						additionalContext: "The user excluded files from this edit. Do not retry excluded changes without explicit user direction.",
					};
				}
			} catch (error) {
				return { block: true, reason: error instanceof Error ? error.message : String(error) };
			} finally {
				pending = false;
			}
			return;
		}
		const { action, apply } = event.input;
		const lspWrite = event.toolName === "lsp" && (
			((action === "rename" || action === "rename_file") && apply !== false) ||
			(action === "code_actions" && apply === true) || action === "request"
		);
		if (Object.hasOwn(blockedWrites, event.toolName) || lspWrite) {
			return { block: true, reason: "Pre-apply review is enabled. Use review_patch to submit a reviewable diff." };
		}
		if (pi.getFlag("review-allow-exec") !== true && !Object.hasOwn(reviewModeTools, event.toolName)) {
			return {
				block: true,
				reason: `Pre-apply review cannot show a diff for ${event.toolName}. Use edit, write, or review_patch for file changes.`,
			};
		}
	});

	pi.registerTool({
		name: "review_patch",
		label: "Review Patch",
		loadMode: "essential",
		approval: "write",
		strict: true,
		description: "Review a complete Git-style unified diff and apply only the files the user approves. Use edit for modifications, removals, and renames, write for new or whole-file text, and review_patch for explicit diffs. Do not retry excluded changes or use another tool to bypass review.",
		parameters: pi.zod.object({
			patch: pi.zod.string().describe("Complete Git-style unified text diff with diff --git headers, a/ and b/ paths relative to the repository root, and valid hunk line counts. No Markdown fences."),
		}),
		async execute(_id, { patch }, signal, _onUpdate, ctx) {
			if (ctx.mode !== "tui" || !ctx.hasUI) throw new Error("Patch review requires an interactive OMP terminal. No files changed.");
			const plan = ctx.sessionModes?.getState().plan.status;
			if (plan === "active" || plan === "paused") throw new Error("Exit plan mode before proposing worktree changes.");
			if (pending) throw new Error("A patch review is already pending. Submit one batch at a time.");
			if (!patch.startsWith("diff --git ") || patch.includes("\0")) throw new Error("Expected a Git-style unified text diff.");
			for (const [, mode] of patch.matchAll(/^(?:(?:old mode|new mode|new file mode|deleted file mode) |index \S+ )([0-7]+)/gm)) {
				if (!/^100[0-7]{3}$/.test(mode)) throw new Error("Only regular-file changes can be reviewed.");
			}
			pending = true;
			try {
				const cwd = await realpath(ctx.cwd);
				const root = await realpath((await git(cwd, ["rev-parse", "--show-toplevel"], signal)).replace(/\r?\n$/, ""));
				const fromRoot = relative(root, cwd);
				if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
					throw new Error("The Git worktree does not contain the session directory.");
				}
				const proposed = patch.endsWith("\n") ? patch : `${patch}\n`;
				const plan = await planGitPatch(root, proposed, signal);
				const selected = await review(ctx, root, plan.groups, signal);
				if (!selected) throw new Error("Patch denied. No files changed. Do not apply this proposal another way.");
				const { paths, stamps, denied } = selectedTargets(plan.groups, selected, plan.stamps);
				let input = plan.input;
				if (denied.length) {
					const parts = plan.sections.filter((_, i) => selected.has(plan.groupIds[i]!));
					input = new Blob(parts);
					const targets = new Set((await patchTargets(root, input, signal)).flat());
					if (targets.size !== paths.length || paths.some(path => !targets.has(path))) {
						throw new Error("The selected patch did not match the approved files. No files changed.");
					}
				}
				await assertUnchanged(paths, stamps);
				// Git's check can consult worktree filters. Run it only on approved
				// sections, never while preparing or showing the review.
				await git(root, [...applyArgs, "--check", "-"], signal, input);
				await assertUnchanged(paths, stamps);
				signal?.throwIfAborted();
				// Once Git starts writing an approved patch, let it finish.
				await git(root, [...applyArgs, "-"], undefined, input);
				const summary = `Approved patch applied to the working tree (${paths.length} paths). Nothing staged.`;
				return { content: [{ type: "text", text: denied.length ? `${summary}\n${excludedNotice(root, denied)}` : summary }] };
			} finally {
				pending = false;
			}
		},
	});
}
