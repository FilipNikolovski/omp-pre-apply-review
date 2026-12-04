import { realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export interface ReviewGroup {
	readonly paths: readonly string[];
	readonly diff: string;
}

async function canonicalTarget(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch (error) {
		const parent = dirname(path);
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path) throw error;
		return join(await canonicalTarget(parent), basename(path));
	}
}

export async function fileLinkKeys(stamps: ReadonlyMap<string, string | null>) {
	// Existing hard links have the same identity. For missing targets, resolve
	// parent aliases so one creation cannot also create an excluded path.
	const entries = await Promise.all(Array.from(stamps, async ([path, stamp]) => {
		const key = stamp === null ? `\0missing:${await canonicalTarget(path)}` : `\0file:${stamp}`;
		return [path, key] as const;
	}));
	return new Map(entries);
}

/** Assign stable group indices to sections sharing any target or dependency. */
export function linkSections(keys: readonly (readonly string[])[]) {
	const parents = keys.map((_, i) => i);
	const owners = new Map<string, number>();
	function root(i: number) {
		while (parents[i] !== i) {
			parents[i] = parents[parents[i]!]!;
			i = parents[i]!;
		}
		return i;
	}
	for (const [i, sectionKeys] of keys.entries()) {
		for (const key of sectionKeys) {
			const owner = owners.get(key);
			if (owner === undefined) owners.set(key, i);
			else parents[root(i)] = root(owner);
		}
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
