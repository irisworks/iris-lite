import { describe, expect, it } from "vitest";
import { stripJsonc } from "../../scripts/install/jsonc.mjs";

describe("stripJsonc", () => {
	it("removes line and block comments and trailing commas so the text parses as JSON", () => {
		const text = `{
	// a line comment
	"a": 1, /* a block
	comment */
	"b": [1, 2,],
	"c": { "d": 3, },
}`;
		expect(JSON.parse(stripJsonc(text))).toEqual({ a: 1, b: [1, 2], c: { d: 3 } });
	});

	it("leaves comment-like text and commas inside strings alone", () => {
		const text = `{ "url": "https://example.com/a//b", "note": "keep /* this */, and this,", "list": ["x,]"] }`;
		expect(JSON.parse(stripJsonc(text))).toEqual({ url: "https://example.com/a//b", note: "keep /* this */, and this,", list: ["x,]"] });
	});
});
