import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { review, terminalText } from "./diff-view";
import { previewNativeEdit, previewNativeWrite } from "./native-edit";
import {
  assertUnchanged,
  fileStamp,
  linkSections,
  readByPath,
  type ReviewGroup,
  type ReviewPlan,
  selectSections,
} from "./review-plan";

const nativeWrites = new Set<string>(["apply_patch", "edit", "write"]);
const blockedWrites = new Set<string>([
  "ast_edit",
  "delete",
  "move",
  "resolve",
]);

const applyArgs = ["apply", "--no-ignore-whitespace", "--whitespace=nowarn"];

async function git(
  cwd: string,
  args: string[],
  signal?: AbortSignal,
  input?: Blob,
) {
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
  if (code !== 0)
    throw new Error(`git ${args[0]}: ${errors.trim() || `exit ${code}`}`);
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    output,
  );
}

async function patchTargets(root: string, input: Blob, signal?: AbortSignal) {
  // Git names a patch's final path in numstat. --reverse swaps the ends and
  // reports sections in reverse order, so pairing preserves moves and copies.
  const readTargets = async (reverse: boolean) => {
    const output = await git(
      root,
      [...applyArgs, "--numstat", "-z", ...(reverse ? ["--reverse"] : []), "-"],
      signal,
      input,
    );
    const paths: string[] = [];
    for (const line of output.split("\0")) {
      if (!line) continue;
      const fields = /^(\d+)\t(\d+)\t([\s\S]+)$/.exec(line);
      if (!fields)
        throw new Error(
          "Only text patches can be reviewed; binary changes are not supported.",
        );
      const path = resolve(root, fields[3]!);
      const rel = relative(root, path);
      if (
        !rel ||
        rel === ".." ||
        rel.startsWith(`..${sep}`) ||
        isAbsolute(rel)
      ) {
        throw new Error("All patch paths must be inside the Git worktree.");
      }
      paths.push(path);
    }
    return paths;
  };
  const [forward, reverse] = await Promise.all([
    readTargets(false),
    readTargets(true),
  ]);
  if (!forward.length || forward.length !== reverse.length)
    throw new Error("Cannot determine the patch's file sections.");
  reverse.reverse();
  return forward.map((path, i) =>
    path === reverse[i] ? [path] : [reverse[i]!, path],
  );
}

async function planGitPatch(root: string, patch: string, signal?: AbortSignal) {
  const input = new Blob([patch]);
  const offsets = Array.from(
    patch.matchAll(/^diff --git /gm),
    (match) => match.index,
  );
  const sections = offsets.map((start, i) =>
    patch.slice(start, offsets[i + 1]),
  );
  const targets = await patchTargets(root, input, signal);
  if (sections.length !== targets.length)
    throw new Error("Expected one Git diff header per file section.");
  const stamps = await readByPath(new Set(targets.flat()), fileStamp);
  const groupIds = await linkSections(stamps, targets);
  const grouped: { paths: Set<string>; sections: string[] }[] = [];
  for (const [i, section] of sections.entries()) {
    const group = (grouped[groupIds[i]!] ??= {
      paths: new Set(),
      sections: [],
    });
    for (const path of targets[i]!) group.paths.add(path);
    group.sections.push(section);
  }
  const groups: ReviewGroup[] = grouped.map((group) => ({
    paths: [...group.paths],
    diff: group.sections.join(""),
  }));
  return { groups, stamps, sections, groupIds, input };
}

export default function preApplyReview(pi: ExtensionAPI) {
  let pending = false;
  const formatOnWrite = lookup("lsp.formatOnWrite");
  const autoRepair = lookup("edit.autoRepair.enabled");

  async function withReview<T>(run: () => Promise<T>): Promise<T> {
    if (pending)
      throw new Error(
        "A patch review is already pending. Submit one batch at a time.",
      );
    pending = true;
    try {
      return await run();
    } finally {
      pending = false;
    }
  }

  async function reviewTargets(
    ctx: ExtensionContext,
    root: string,
    { groups, stamps: before }: ReviewPlan,
    signal?: AbortSignal,
  ) {
    const decision = await review(ctx, root, groups, signal);
    if (!decision) return null;
    const { selected, reasons } = decision;
    if (selected.size === groups.length) return { selected, stamps: before };
    const stamps = new Map<string, string | null>();
    const rejected: string[] = [];
    for (const [i, group] of groups.entries()) {
      for (const path of group.paths) {
        if (selected.has(i)) {
          stamps.set(path, before.get(path)!);
        } else {
          const reason = reasons
            .get(path)!
            .trim()
            .replace(/[\r\n\u2028\u2029]+/gu, " ");
          rejected.push(
            `- ${terminalText(relative(root, path))} - Change rejected: ${terminalText(reason) || "No reason provided"}`,
          );
        }
      }
    }
    // Deliver the review before applying anything, without interrupting the approved tool call.
    await pi.sendUserMessage(rejected.join("\n"), { deliverAs: "aside" });
    return { selected, stamps };
  }

  pi.on("tool_call", async (event, ctx) => {
    if (nativeWrites.has(event.toolName)) {
      if (ctx.mode !== "tui" || !ctx.hasUI) {
        return {
          block: true,
          reason: "Pre-apply edit review requires an interactive OMP terminal.",
        };
      }
      return withReview(async () => {
        const isWrite = event.toolName === "write";
        if (
          formatOnWrite?.get(pi.pi.settings) === true ||
          (!isWrite && autoRepair?.get(pi.pi.settings) === true)
        ) {
          throw new Error(
            "Automatic formatting or edit repair can change the approved diff. Disable it or submit the exact final diff with review_patch.",
          );
        }
        const preview = isWrite ? previewNativeWrite : previewNativeEdit;
        const proposal = await preview(
          ctx.cwd,
          event.input,
          ctx.localProtocolOptions,
        );
        const approved = await reviewTargets(ctx, ctx.cwd, proposal);
        if (!approved) {
          return {
            block: true,
            reason:
              "Edit denied. No files changed. Do not apply this proposal another way.",
          };
        }
        const { selected, stamps } = approved;
        if (!stamps.size)
          return {
            block: true,
            reason:
              "No files approved. No files changed. Do not retry the rejected changes.",
          };
        let input: Record<string, unknown> | undefined;
        if (selected.size !== proposal.groups.length) {
          if (!proposal.restrict)
            throw new Error(
              "This edit cannot be separated into independent changes. No files changed.",
            );
          await assertUnchanged(stamps);
          input = await proposal.restrict(selected, stamps);
        }
        if (proposal.recheckTargets) await proposal.recheckTargets();
        await assertUnchanged(stamps);
        if (input) {
          return {
            input,
            additionalContext:
              "The user excluded files from this edit. Do not retry excluded changes without explicit user direction.",
          };
        }
      }).catch((error: unknown) => ({
        block: true,
        reason: error instanceof Error ? error.message : String(error),
      }));
    }
    const { action, apply } = event.input;
    const lspWrite =
      event.toolName === "lsp" &&
      (((action === "rename" || action === "rename_file") && apply !== false) ||
        (action === "code_actions" && apply === true) ||
        action === "request");
    if (blockedWrites.has(event.toolName) || lspWrite) {
      return {
        block: true,
        reason:
          "Pre-apply review is enabled. Use review_patch to submit a reviewable diff.",
      };
    }
  });

  pi.registerTool({
    name: "review_patch",
    label: "Review Patch",
    loadMode: "essential",
    approval: "write",
    strict: true,
    description:
      "Review a complete Git-style unified diff and apply only the files the user approves. Use edit for modifications, removals, and renames, write for new or whole-file text, and review_patch for explicit diffs. Do not retry excluded changes or use another tool to bypass review.",
    parameters: pi.zod.object({
      patch: pi.zod
        .string()
        .describe(
          "Complete Git-style unified text diff with diff --git headers, a/ and b/ paths relative to the repository root, and valid hunk line counts. No Markdown fences.",
        ),
    }),
    async execute(_id, { patch }, signal, _onUpdate, ctx) {
      if (ctx.mode !== "tui" || !ctx.hasUI)
        throw new Error(
          "Patch review requires an interactive OMP terminal. No files changed.",
        );
      const plan = ctx.sessionModes?.getState().plan.status;
      if (plan === "active" || plan === "paused")
        throw new Error("Exit plan mode before proposing worktree changes.");
      return withReview(async () => {
        if (!patch.startsWith("diff --git ") || patch.includes("\0"))
          throw new Error("Expected a Git-style unified text diff.");
        for (const [, mode] of patch.matchAll(
          /^(?:(?:old mode|new mode|new file mode|deleted file mode) |index \S+ )([0-7]+)/gm,
        )) {
          if (!/^100[0-7]{3}$/.test(mode))
            throw new Error("Only regular-file changes can be reviewed.");
        }
        const cwd = await realpath(ctx.cwd);
        const root = await realpath(
          (await git(cwd, ["rev-parse", "--show-toplevel"], signal)).replace(
            /\r?\n$/,
            "",
          ),
        );
        const fromRoot = relative(root, cwd);
        if (
          fromRoot === ".." ||
          fromRoot.startsWith(`..${sep}`) ||
          isAbsolute(fromRoot)
        ) {
          throw new Error(
            "The Git worktree does not contain the session directory.",
          );
        }
        const proposed = patch.endsWith("\n") ? patch : `${patch}\n`;
        const plan = await planGitPatch(root, proposed, signal);
        const approved = await reviewTargets(ctx, root, plan, signal);
        if (!approved)
          throw new Error(
            "Patch denied. No files changed. Do not apply this proposal another way.",
          );
        const { selected, stamps } = approved;
        if (!stamps.size)
          return {
            content: [
              {
                type: "text",
                text: "No files approved. No files changed. Do not retry the rejected changes.",
              },
            ],
          };
        let input = plan.input;
        if (selected.size !== plan.groups.length) {
          input = new Blob(
            selectSections(plan.sections, plan.groupIds, selected),
          );
          const targets = (await patchTargets(root, input, signal)).flat();
          if (
            new Set(targets).size !== stamps.size ||
            targets.some((path) => !stamps.has(path))
          ) {
            throw new Error(
              "The selected patch did not match the approved files. No files changed.",
            );
          }
        }
        await assertUnchanged(stamps);
        // Git's check can consult worktree filters. Run it only on approved
        // sections, never while preparing or showing the review.
        await git(root, [...applyArgs, "--check", "-"], signal, input);
        await assertUnchanged(stamps);
        signal?.throwIfAborted();
        // Once Git starts writing an approved patch, let it finish.
        await git(root, [...applyArgs, "-"], undefined, input);
        const summary = `Approved patch applied to the working tree (${stamps.size} paths). Nothing staged.`;
        return { content: [{ type: "text", text: summary }] };
      });
    },
  });
}
