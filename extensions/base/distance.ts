/** Levenshtein distance over one row. */
export function editDistance(a: string, b: string): number {
	const row = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		let previous = row[0] as number;
		row[0] = i;
		for (let j = 1; j <= b.length; j++) {
			const before = row[j] as number;
			row[j] = Math.min((row[j] as number) + 1, (row[j - 1] as number) + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
			previous = before;
		}
	}
	return row[b.length] as number;
}

/** Up to `limit` of `names` closest to `word`: those that contain it or are contained first, then by edit distance within half its length. */
export function nearest(word: string, names: string[], limit = 8): string[] {
	const wanted = word.toLowerCase();
	return names
		.map((name) => {
			const lower = name.toLowerCase();
			return { name, score: lower.includes(wanted) || wanted.includes(lower) ? 0 : editDistance(wanted, lower) };
		})
		.filter((entry) => entry.score <= Math.max(2, Math.floor(wanted.length / 2)))
		.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name))
		.slice(0, limit)
		.map((entry) => entry.name);
}
