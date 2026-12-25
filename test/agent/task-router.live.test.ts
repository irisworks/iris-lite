// The examples against the real router model on Anthropic. Skipped unless the key is set:
//   ANTHROPIC_API_KEY=... npx vitest run test/agent/task-router.live.test.ts
import { describe, expect, it } from "vitest";
import { ANTHROPIC_ROUTER_MODEL, parseDecision, routerPrompt } from "../../src/agent/task-router";
import { EXAMPLES } from "./task-router-examples";

const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const key = env.ANTHROPIC_API_KEY;

describe.skipIf(!key)("task router, on the real model", () => {
	it.each(EXAMPLES)("$message -> $expected", async ({ tasks, recent, message, expected }) => {
		const [system, user] = routerPrompt(tasks, recent, message);
		const response = await fetch("https://api.anthropic.com/v1/messages", {
			method: "POST",
			headers: { "x-api-key": key!, "anthropic-version": "2023-06-01", "content-type": "application/json" },
			body: JSON.stringify({ model: ANTHROPIC_ROUTER_MODEL, max_tokens: 1000, system: system.content, messages: [user] }),
		});
		expect(response.ok).toBe(true);
		const { content } = (await response.json()) as { content: { type: string; text?: string }[] };
		const decision = parseDecision(content.map((part) => part.text ?? "").join(""), tasks);
		expect(decision.kind === "task" ? `task ${decision.n}` : decision.kind).toBe(expected);
	});
});
