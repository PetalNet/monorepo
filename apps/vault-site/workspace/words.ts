export type Page = [slug: string, title: string];
export interface Graph {
	points: [number, number, number][];
	edges: [number, number][];
	unlinked: number[];
}
export const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];

// Both the build and browser select the same small JSON shard without a manifest.
export function bucket(key: string) {
	let hash = 0;

	for (const char of key) {
		hash = (hash * 31 + (char.codePointAt(0) ?? 0)) & 127;
	}

	return hash;
}
