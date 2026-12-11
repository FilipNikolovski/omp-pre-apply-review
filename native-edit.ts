import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import {
  type ExtensionContext,
  unwrapHashlineHeaderPath,
} from "@oh-my-pi/pi-coding-agent";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { resolveToCwd } from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import {
  editInspect,
  EditSession,
  EditStore,
  type EditWriteRequest,
  hashlineStripPrefixes,
  structuredPatchHunks,
} from "@oh-my-pi/pi-natives";
import {
  assertUnchanged,
  fileStamp,
  type FileStamps,
  linkSections,
  readByPath,
  type ReviewGroup,
  type ReviewPlan,
  selectSections,
} from "./review-plan";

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

interface NativeProposal extends ReviewPlan {
  restrict?: (
    selected: ReadonlySet<number>,
    approved: FileStamps,
  ) => Promise<Record<string, unknown>>;
  recheckTargets?: () => Promise<void>;
}

type LocalProtocolOptions = ExtensionContext["localProtocolOptions"];
type LocalTargetResolver = (raw: string) => Promise<string>;

interface EditPreviewContext {
  readonly cwd: string;
  readonly home: string;
  readonly mode: string;
  readonly resolveLocal: LocalTargetResolver;
}

function isLocalTarget(raw: string) {
  return /^local:\//i.test(raw);
}

async function locateLocalTarget(
  raw: string,
  tool: "edit" | "write",
  cwd: string,
  options: LocalProtocolOptions,
): Promise<string> {
  if (!isLocalTarget(raw))
    throw new Error("Pre-apply review supports only local:// URL targets.");
  const unresolved =
    "Cannot resolve this local:// target in the calling session. No files changed.";
  if (!options) throw new Error(unresolved);
  const router = InternalUrlRouter.instance();
  const target = router.peelWriteSelector(raw, tool);
  const context = { cwd, localProtocolOptions: options };
  const path = await router.locate(target, context, { create: true });
  if (!path || !isAbsolute(path)) throw new Error(unresolved);
  if (path === router.locateSync("local://", context)) {
    throw new Error(
      "A local:// target must name a file, not the session root. No files changed.",
    );
  }
  return path;
}

function trackLocalTargets(
  tool: "edit" | "write",
  cwd: string,
  options: LocalProtocolOptions,
) {
  let paths: Map<string, string> | undefined;
  const locate = (raw: string) => locateLocalTarget(raw, tool, cwd, options);
  return {
    async resolve(raw: string) {
      const known = paths?.get(raw);
      if (known !== undefined) return known;
      const path = await locate(raw);
      (paths ??= new Map()).set(raw, path);
      return path;
    },
    get recheckTargets() {
      if (!paths) return;
      const reviewed = paths;
      return async () => {
        for (const [raw, path] of reviewed) {
          if ((await locate(raw).catch(() => undefined)) !== path) {
            throw new Error(
              "A local:// target changed during review. No files changed.",
            );
          }
        }
      };
    },
  };
}

function renderGroup(
  cwd: string,
  paths: readonly string[],
  files: Map<string, FileSnapshot>,
  notes: readonly string[],
): ReviewGroup {
  const sections = [...notes];
  for (const path of paths) {
    const { oldText, newText } = files.get(path)!;
    const name = JSON.stringify(relative(cwd, path));
    if (oldText === newText) {
      sections.push(`Rewrite ${name} (no text changes)`);
      continue;
    }
    const heading = `${oldText === null ? "Create" : newText === null ? "Delete" : "Update"} ${name}`;
    const hunks = structuredPatchHunks(oldText ?? "", newText ?? "", 3).map(
      (hunk) =>
        `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@\n${hunk.lines.join("\n")}`,
    );
    sections.push([heading, ...hunks].join("\n"));
  }
  return { paths, diff: `${sections.join("\n")}\n` };
}

export async function previewNativeWrite(
  cwd: string,
  input: Record<string, unknown>,
  options: LocalProtocolOptions,
): Promise<NativeProposal> {
  const { path: rawPath, content } = input;
  if (
    typeof rawPath !== "string" ||
    typeof content !== "string" ||
    content.includes("\0") ||
    !content.isWellFormed()
  ) {
    throw new Error(
      "A reviewable write needs a file path and literal UTF-8 text.",
    );
  }
  const name = unwrapHashlineHeaderPath(rawPath);
  const local = isLocalTarget(name)
    ? trackLocalTargets("write", cwd, options)
    : undefined;
  let path: string;
  if (local) {
    path = await local.resolve(name);
  } else {
    const suffix =
      process.platform === "win32" && /^[a-z]:[\\/]/i.test(name)
        ? name.slice(2)
        : name;
    if (!suffix || /[:\0]|[\\/]$/.test(suffix)) {
      throw new Error(
        "Pre-apply write review supports ordinary files and local:// targets, not other URLs, selectors, or archive entries.",
      );
    }
    path = resolve(resolveToCwd(name, cwd));
  }
  // Do not preview read projections that the native writer might strip using
  // its private snapshot history. A literal diff can represent that text.
  const lines = content.split("\n");
  const stripped = hashlineStripPrefixes(lines);
  if (
    lines.some((line) => /^\s*\[[^#\r\n]+#[^ \t\r\n]*\]\s*$/.test(line)) ||
    lines.length !== stripped.length ||
    lines.some((line, i) => line !== stripped[i])
  ) {
    throw new Error(
      "Write literal content without read-tool headers or line numbers, or use edit or review_patch.",
    );
  }
  const file = await snapshotFile(path);
  const old = file.oldText;
  let next = content;
  if (old && old[old.indexOf("\n") - 1] === "\r" && !next.includes("\r"))
    next = next.replaceAll("\n", "\r\n");
  if (old?.startsWith("\uFEFF") && next && !next.startsWith("\uFEFF"))
    next = `\uFEFF${next}`;
  file.newText = next;
  const notes =
    next.startsWith("#!") && !next.startsWith("#![")
      ? ["The shebang also requests executable permission bits."]
      : [];
  const stamps = new Map([[path, file.stamp]]);
  await assertUnchanged(stamps);
  const group = renderGroup(cwd, [path], new Map([[path, file]]), notes);
  return { groups: [group], stamps, recheckTargets: local?.recheckTargets };
}

function editArgs(input: Record<string, unknown>) {
  if (typeof input.old_string === "string")
    return { mode: "replace", args: input };
  if (Array.isArray(input.edits)) return { mode: "patch", args: input };
  const text = input.input ?? input._input;
  if (typeof text === "string") {
    const args = { input: text };
    if (/^(?:\[[^\r\n]+#[a-f\d]{4}\]|¶+[^\r\n]+#[a-f\d]{4})\s*$/im.test(text))
      return { mode: "hashline", args };
    if (/^\*\*\* (?:Edit File:|Find(?: all)?\s*$)/m.test(text))
      return { mode: "sloppy", args };
    if (/^\*\*\* (?:Add|Update|Delete) File:/m.test(text))
      return { mode: "apply_patch", args };
  }
  throw new Error(
    "Cannot review this edit format. Use a standard file edit or submit a text diff with review_patch.",
  );
}

async function inspectPaths(ctx: EditPreviewContext, json: string) {
  const inspected = editInspect(ctx.mode, json);
  const targets = new Set<string>();
  async function add(path: string) {
    if (isLocalTarget(path)) {
      targets.add(await ctx.resolveLocal(path));
    } else {
      if (/^[a-z][a-z\d+.-]*:\//i.test(path) && !/^[a-z]:[\\/]/i.test(path)) {
        throw new Error("Pre-apply review supports only local:// URL targets.");
      }
      targets.add(
        resolve(
          ctx.cwd,
          path.startsWith("~/") ? resolve(ctx.home, path.slice(2)) : path,
        ),
      );
    }
  }
  for (const path of inspected.paths) await add(path);
  for (const op of inspected.fileOps) if (op.to !== undefined) await add(op.to);
  return [...targets];
}

// Capture the native writer requests, not just a diff of final text: a move or
// delete/recreate can have effects that two equal text snapshots do not show.
async function stageWrites(ctx: EditPreviewContext, json: string) {
  // The engine stages the complete batch before invoking its host writer. The
  // substitute writer only records intended bytes, and its store is disposable.
  const session = new EditSession(
    new EditStore(),
    {
      cwd: ctx.cwd,
      mode: ctx.mode,
      homeDir: ctx.home,
      rawInput: false,
      allowFuzzy: false,
      fuzzyThreshold: 1,
      enforceSeenLines: false,
      maxColumns: 0,
      blockAutoGenerated: false,
      planActive: false,
      planWritableRoots: [],
      urlSchemes: ["local"],
      urlAliasSchemes: ["local"],
    },
    undefined,
    async (_error, url) => {
      try {
        return { path: await ctx.resolveLocal(url), planWritable: true };
      } catch (error) {
        return {
          error: error instanceof Error ? error.message : String(error),
          planWritable: false,
        };
      }
    },
  );
  const writes: EditWriteRequest[] = [];
  try {
    session.setArgsJson(json);
    session.finish();
    const outcome = await session.apply(
      { lspFlush: false },
      async (_error, request) => {
        if (request.op !== "delete" && request.content === undefined) {
          throw new Error(`The edit did not provide text for ${request.path}.`);
        }
        writes.push(request);
        return { written: request.op === "delete" ? "" : request.content! };
      },
    );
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
    if (
      match[1]!.toUpperCase() === "CUT" ||
      name !== undefined ||
      !operand.endsWith(":") ||
      !body
    ) {
      keys.push(`\0register:${name ?? ""}`);
    }
  }
  return keys;
}

async function splitNativeEdit(
  ctx: EditPreviewContext,
  input: string,
  stamps: FileStamps,
) {
  if (stamps.size < 2) return;
  const { mode } = ctx;
  const header =
    mode === "hashline"
      ? /^[ \t]*(?:\[[^\r\n]+#[a-f\d]{4}\]|¶+[^\r\n]+#[a-f\d]{4})[ \t]*\r?$/gim
      : mode === "apply_patch"
        ? /^\*\*\* (?:Add|Update|Delete) File: /gm
        : mode === "sloppy"
          ? /^[ \t]*\*\*\*[ \t]+(?:Edit|Update)[ \t]+File:/gim
          : undefined;
  if (!header) return;
  const offsets = Array.from(input.matchAll(header), (match) => match.index);
  if (offsets.length < 2) return;
  const last = offsets.at(-1)!;
  const end = /^[ \t]*\[?\*\*\*[ \t]+End[ \t]+Patch\b/im.exec(
    input.slice(last),
  );
  const tail = end ? last + end.index : input.length;
  const prefix = input.slice(0, offsets[0]);
  const suffix = input.slice(tail);
  const sections = offsets.map((offset, i) =>
    input.slice(offset, offsets[i + 1] ?? tail),
  );
  const sectionPaths = await Promise.all(
    sections.map((section) =>
      inspectPaths(ctx, JSON.stringify({ input: prefix + section + suffix })),
    ),
  );
  if (
    sectionPaths.some(
      (paths) => !paths.length || paths.some((path) => !stamps.has(path)),
    )
  )
    return;
  const groupIds = await linkSections(
    stamps,
    sectionPaths,
    mode === "hashline" ? (i) => registerKeys(sections[i]!) : undefined,
  );
  const byPath = new Map<string, number>();
  for (const [i, paths] of sectionPaths.entries()) {
    for (const path of paths) byPath.set(path, groupIds[i]!);
  }
  if (byPath.size !== stamps.size) return;
  return { prefix, suffix, sections, groupIds, byPath };
}

function renderEditGroups(
  cwd: string,
  files: Map<string, FileSnapshot>,
  writes: readonly EditWriteRequest[],
  byPath?: ReadonlyMap<string, number>,
): ReviewGroup[] {
  const groupedPaths: string[][] = [];
  for (const path of files.keys())
    (groupedPaths[byPath?.get(path) ?? 0] ??= []).push(path);
  const notes: string[][] = [];
  for (const write of writes) {
    const source = files.get(write.path);
    if (!source)
      throw new Error(
        `The edit resolved to an unexpected path: ${write.path}. Re-read it using its ordinary file path.`,
      );
    if (write.moveTo) {
      const destination = files.get(write.moveTo);
      if (!destination)
        throw new Error(
          `The edit resolved to an unexpected move destination: ${write.moveTo}`,
        );
      destination.newText = write.content!;
      source.newText = null;
      const group = byPath?.get(write.path) ?? 0;
      (notes[group] ??= []).push(
        `Move ${JSON.stringify(relative(cwd, write.path))} to ${JSON.stringify(relative(cwd, write.moveTo))}`,
      );
    } else {
      source.newText = write.content ?? null;
    }
  }
  return groupedPaths.map((members, i) =>
    renderGroup(cwd, members, files, notes[i] ?? []),
  );
}

export async function previewNativeEdit(
  cwd: string,
  input: Record<string, unknown>,
  options: LocalProtocolOptions,
): Promise<NativeProposal> {
  const { mode, args } = editArgs(input);
  const json = JSON.stringify(args);
  const local = trackLocalTargets("edit", cwd, options);
  const ctx: EditPreviewContext = {
    cwd,
    home: homedir(),
    mode,
    resolveLocal: local.resolve,
  };
  const paths = await inspectPaths(ctx, json);
  if (!paths.length) throw new Error("The edit names no files to review.");
  const files = await readByPath(paths, snapshotFile);
  const stamps = new Map<string, string | null>();
  for (const [path, file] of files) stamps.set(path, file.stamp);
  const writes = await stageWrites(ctx, json);
  if (!writes.length) throw new Error("No file changes to review.");
  await assertUnchanged(stamps);

  const candidate =
    typeof args.input === "string"
      ? await splitNativeEdit(ctx, args.input, stamps)
      : undefined;
  const plan =
    candidate &&
    writes.every(
      (write) =>
        !write.moveTo ||
        candidate.byPath.get(write.path) === candidate.byPath.get(write.moveTo),
    )
      ? candidate
      : undefined;
  const groups = renderEditGroups(cwd, files, writes, plan?.byPath);
  const recheckTargets = local.recheckTargets;
  if (!plan || groups.length < 2) return { groups, stamps, recheckTargets };

  return {
    groups,
    stamps,
    recheckTargets,
    async restrict(selected, approved) {
      const parts = selectSections(plan.sections, plan.groupIds, selected);
      const revised = { input: plan.prefix + parts.join("") + plan.suffix };
      const effective = JSON.stringify(revised);
      const targets = await inspectPaths(ctx, effective);
      const mismatch =
        "The selected files cannot be separated without changing the reviewed edit. No files changed.";
      if (
        targets.length !== approved.size ||
        targets.some((path) => !approved.has(path))
      )
        throw new Error(mismatch);
      const expected = writes.filter((write) => approved.has(write.path));
      const actual = await stageWrites(ctx, effective);
      if (
        actual.length !== expected.length ||
        actual.some((write, i) => {
          const before = expected[i]!;
          return (
            write.op !== before.op ||
            write.path !== before.path ||
            write.moveTo !== before.moveTo ||
            write.content !== before.content
          );
        })
      )
        throw new Error(mismatch);
      return revised;
    },
  };
}
