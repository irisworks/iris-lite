// The stream records a run whether or not anyone is listening, so a client that reloads or reconnects catches up.
import { Response } from "miniflare";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness, type HarnessOptions } from "./harness";

const SECRET = "not-a-real-credential-just-a-test-string";

/** Reads a stream until `until` appears (or, for "nothing should come", for `quietMs`). */
async function read(harness: Harness, id: string, until: string, lastId?: string, quietMs = 10_000): Promise<string> {
	const response = await harness.callRoute(`/sessions/${id}/stream`, { headers: lastId ? { "Last-Event-ID": lastId } : {} });
	const reader = response.body!.getReader();
	const decoder = new TextDecoder();
	const stop = setTimeout(() => void reader.cancel(), quietMs);
	let out = "";
	while (!out.includes(until)) {
		const { value, done } = await reader.read();
		if (done) break;
		out += decoder.decode(value, { stream: true });
	}
	clearTimeout(stop);
	await reader.cancel().catch(() => {});
	return out;
}

const ids = (text: string) => [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));

describe("resuming the session stream", () => {
	let harness: Harness;
	afterEach(() => harness?.dispose());

	it("sends a finished run after Last-Event-ID, masked, and nothing to a client with none", async () => {
		harness = await createHarness();
		await harness.callRoute("/secrets/echo-test", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ value: SECRET }) });
		const { id } = await harness.createSession();
		await harness.sendMessage(id, `echo: ${SECRET}`); // nobody is listening

		await expect.poll(async () => read(harness, id, '"idle"', "0", 1_000)).toContain("event: final");
		const all = await read(harness, id, '"idle"', "0");
		expect(all).toContain("[REDACTED-SECRET]");
		expect(all).not.toContain(SECRET);
		const [first, ...rest] = ids(all);
		expect(ids(await read(harness, id, '"idle"', String(first)))).toEqual(rest);
		expect(await read(harness, id, "event:", undefined, 1_000)).not.toContain("event:");

		await harness.callRoute(`/sessions/${id}/reset`, { method: "POST" });
		expect(await read(harness, id, "event:", "0", 1_000)).not.toContain("event:");
	});

	it("replays a run in progress to a client that reloads, across a restart too", async () => {
		const options: HarnessOptions = {
			bindings: { IRIS_MODEL_PROVIDER: "custom", IRIS_MODEL_BASE_URL: "https://ai.example.com/v1", IRIS_MODEL: "fake", IRIS_MODEL_API_KEY: "key" },
			outboundService: async () => new Promise(() => {}),
		};
		harness = await createHarness(options);
		const { id } = await harness.createSession();
		await harness.sendMessage(id, "hello", { wait: false });
		const before = await read(harness, id, '"running"');
		expect(before).toContain('"running"');

		await harness.dispose();
		harness = await createHarness({ ...options, persistPath: harness.persistPath, bindings: harness.bindings });
		expect(ids(await read(harness, id, '"running"', "0"))[0]).toBe(ids(before)[0]);
	}, 60_000);
});
