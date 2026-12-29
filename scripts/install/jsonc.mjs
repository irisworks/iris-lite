/** Removes // and block comments and trailing commas outside strings, so wrangler.jsonc can be read as JSON. */
export function stripJsonc(text) {
	let out = "";
	let inString = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		const next = text[i + 1];
		if (inString) {
			out += c;
			if (c === "\\") out += text[++i];
			else if (c === '"') inString = false;
		} else if (c === '"') {
			inString = true;
			out += c;
		} else if (c === "/" && next === "/") {
			while (i < text.length && text[i] !== "\n") i++;
			out += "\n";
		} else if (c === "/" && next === "*") {
			i += 2;
			while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
			i++;
		} else if (c === "}" || c === "]") {
			out = out.replace(/,(\s*)$/, "$1") + c; // a string would end in a quote, so this comma is never inside one
		} else out += c;
	}
	return out;
}
