// The examples against the real router model on Workers AI. Skipped unless both variables are set:
//   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... npx vitest run test/agent/task-router.live.test.ts
import { describe, expect, it } from "vitest";
import { parseDecision, ROUTER_MODEL, routerPrompt } from "../../src/agent/task-router";
import { EXAMPLES } from "./task-router-examples";

const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = env;

describe.skipIf(!account || !token)("task router, on the real model", () => {
	it.each(EXAMPLES)("$message -> $expected", async ({ tasks, recent, message, expected }) => {
		const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${ROUTER_MODEL}`, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}` },
			body: JSON.stringify({ messages: routerPrompt(tasks, recent, message), max_tokens: 20, temperature: 0 }),
		});
		expect(response.ok).toBe(true);
		const { result } = (await response.json()) as { result: { response?: string } };
		const decision = parseDecision(result.response, tasks);
		expect(decision.kind === "task" ? `task ${decision.n}` : decision.kind).toBe(expected);
	});
});
