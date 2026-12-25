import { describe, expect, it } from "vitest";
import { parseDecision, parseTitle, routerPrompt, shouldRoute } from "../../src/agent/task-router";
import { EXAMPLES } from "./task-router-examples";

const tasks = EXAMPLES[0].tasks; // task 1 is current

describe("parseDecision", () => {
	it.each([
		["current", { kind: "current" }],
		["task 2", { kind: "task", n: 2 }],
		["Task #3.", { kind: "task", n: 3 }],
		["**task 2** - it names the taxes", { kind: "task", n: 2 }],
		["new: Lasagne recipe", { kind: "new", title: "Lasagne recipe" }],
		['"new"', { kind: "new", title: "" }],
		["task 1", { kind: "current" }], // already there
		["task 9", { kind: "current" }],
		["New York is lovely", { kind: "current" }],
		["I think task 2", { kind: "current" }],
		["", { kind: "current" }],
		[undefined, { kind: "current" }],
	])("reads %j", (reply, decision) => {
		expect(parseDecision(reply, tasks)).toEqual(decision);
	});
});

describe("shouldRoute", () => {
	it("skips short follow-ups and replies to a message", () => {
		for (const text of ["yes", "ok thanks", "go ahead", '[Replying to Iris: "the 3rd or the 4th?"]\nthe second of those two please']) {
			expect(shouldRoute(text)).toBe(false);
		}
		expect(shouldRoute("back to taxes")).toBe(true);
	});
});

describe("routerPrompt", () => {
	it("lists the tasks, the recent messages and the new one, each on one clipped line", () => {
		const [system, user] = routerPrompt(tasks, EXAMPLES[0].recent, `line one\nline two ${"x".repeat(500)}`);
		expect(system.role).toBe("system");
		expect(user.content).toContain("1. Flights to Tokyo (current) - last: Is the morning flight cheaper?");
		expect(user.content).toContain("3. untitled - last: The nginx config");
		expect(user.content).toContain("user: Find me flights");
		expect(user.content.split("New message: ")[1]).toHaveLength(300);
	});
});

describe("parseTitle", () => {
	it("takes only an answer in the asked form", () => {
		expect(parseTitle("title: Uber homepage.")).toBe("Uber homepage");
		expect(parseTitle("Hello, how can I help?")).toBe("");
	});
});
