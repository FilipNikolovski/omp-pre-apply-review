import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export interface ReviewGroup {
  readonly paths: readonly string[];
  readonly diff: string;
}

export type FileStamps = ReadonlyMap<string, string | null>;

export interface ReviewPlan {
  readonly groups: readonly ReviewGroup[];
  readonly stamps: FileStamps;
}

export async function fileStamp(path: string): Promise<string | null> {
  try {
    const st = await lstat(path, { bigint: true });
    if (!st.isFile()) throw new Error(`Not a regular file: ${path}`);
    return `${st.dev}:${st.ino}:${st.mode}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function assertUnchanged(before: FileStamps): Promise<void> {
  const matches = await Promise.all(
    Array.from(
      before,
      async ([path, stamp]) => (await fileStamp(path)) === stamp,
    ),
  );
  if (matches.includes(false)) {
    throw new Error(
      "A target file changed during review. No edit was applied; re-read it and propose a fresh edit.",
    );
  }
}

export async function readByPath<T>(
  paths: Iterable<string>,
  load: (path: string) => Promise<T>,
): Promise<Map<string, T>> {
  return new Map(
    await Promise.all(
      Array.from(paths, async (path) => [path, await load(path)] as const),
    ),
  );
}

async function canonicalTarget(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path)
      throw error;
    return join(await canonicalTarget(parent), basename(path));
  }
}

async function fileLinkKeys(stamps: FileStamps) {
  // Existing hard links have the same identity. For missing targets, resolve
  // parent aliases so one creation cannot also create an excluded path.
  const entries = await Promise.all(
    Array.from(stamps, async ([path, stamp]) => {
      const key =
        stamp === null
          ? `\0missing:${await canonicalTarget(path)}`
          : `\0file:${stamp}`;
      return [path, key] as const;
    }),
  );
  return new Map(entries);
}

/** Assign stable group indices to sections sharing any target or dependency. */
export async function linkSections(
  stamps: FileStamps,
  sectionPaths: readonly (readonly string[])[],
  extraKeys?: (i: number) => readonly string[],
): Promise<number[]> {
  const pathKeys = await fileLinkKeys(stamps);
  const parents = sectionPaths.map((_, i) => i);
  const owners = new Map<string, number>();
  function root(i: number) {
    while (parents[i] !== i) {
      parents[i] = parents[parents[i]!]!;
      i = parents[i]!;
    }
    return i;
  }
  function link(i: number, key: string) {
    const owner = owners.get(key);
    if (owner === undefined) owners.set(key, i);
    else parents[root(i)] = root(owner);
  }
  for (const [i, paths] of sectionPaths.entries()) {
    for (const path of paths) link(i, pathKeys.get(path)!);
    if (extraKeys) for (const key of extraKeys(i)) link(i, key);
  }

  const indices = new Map<number, number>();
  return parents.map((_, i) => {
    const id = root(i);
    const known = indices.get(id);
    if (known !== undefined) return known;
    const next = indices.size;
    indices.set(id, next);
    return next;
  });
}

export function selectSections(
  sections: readonly string[],
  groupIds: readonly number[],
  selected: ReadonlySet<number>,
): string[] {
  return sections.filter((_, i) => selected.has(groupIds[i]!));
}
