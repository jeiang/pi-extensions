/** Display-only views of JSON tool output: a YAML-like tree the user reads; the agent still gets the JSON. */

const scalar = (value: unknown): string => {
	if (typeof value === "string") return value === "" || value !== value.trim() ? JSON.stringify(value) : value;
	return JSON.stringify(value) ?? String(value);
};

const isBranch = (value: unknown): value is object => typeof value === "object" && value !== null && Object.keys(value).length > 0;

/** `value` as indented `key: value` lines, arrays as `- item`, multi-line strings as `|` blocks. */
export function tree(value: unknown): string[] {
	const indent = (rows: string[]) => rows.map((row) => `  ${row}`);
	const field = (head: string, item: unknown): string[] => {
		if (typeof item === "string" && item.includes("\n")) return [`${head} |`, ...indent(item.replace(/\n$/, "").split("\n"))];
		if (!isBranch(item)) return [`${head} ${scalar(item)}`];
		return [head, ...indent(tree(item))];
	};
	if (Array.isArray(value)) {
		if (value.length === 0) return ["[]"];
		return value.flatMap((item) => {
			if (!isBranch(item)) return field("-", item);
			const [first = "", ...rest] = tree(item);
			return [`- ${first}`, ...indent(rest)];
		});
	}
	if (isBranch(value)) return Object.entries(value).flatMap(([key, item]) => field(`${key}:`, item));
	return [typeof value === "object" ? JSON.stringify(value) : scalar(value)];
}

/** `text` with its JSON object or array, alone or after leading prose lines, shown as a tree; undefined when it holds none. */
export function readableJson(text: string): string | undefined {
	const at = text.search(/^[[{]/m);
	if (at < 0) return undefined;
	try {
		const value: unknown = JSON.parse(text.slice(at));
		if (typeof value !== "object" || value === null) return undefined;
		return `${text.slice(0, at)}${tree(value).join("\n")}`;
	} catch {
		return undefined;
	}
}

/** Tool-call arguments in JSON as `key=value` pairs with strings unquoted; the JSON itself when it does not parse. */
export function readableArgs(json: string): string {
	try {
		const value: unknown = JSON.parse(json);
		if (typeof value !== "object" || value === null || Array.isArray(value)) return json;
		return Object.entries(value)
			.map(([key, item]) => `${key}=${typeof item === "string" && item !== "" && !/\s/.test(item) ? item : (JSON.stringify(item) ?? String(item))}`)
			.join(" ");
	} catch {
		return json;
	}
}
