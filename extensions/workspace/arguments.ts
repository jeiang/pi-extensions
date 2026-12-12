/**
 * A direct call to a tool whose declaration the model was not sent carries its arrays as JSON text, which pi then
 * wraps as a one-item array or rejects. This parses `fields` back into arrays before validation.
 */
export const parsedArrays =
	<T>(...fields: string[]) =>
	(args: unknown): T => {
		if (!args || typeof args !== "object") return args as T;
		const parsed: Record<string, unknown> = { ...args };
		for (const field of fields) {
			const value = parsed[field];
			if (typeof value !== "string" || !value.trimStart().startsWith("[")) continue;
			try {
				const array: unknown = JSON.parse(value);
				if (Array.isArray(array)) parsed[field] = array;
			} catch {
				// Not JSON after all: validation reports the string.
			}
		}
		return parsed as T;
	};
