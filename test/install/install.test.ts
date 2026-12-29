import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { randomWorkerName, runInstall, setNetworkAttemptTimeout, workerNameFlag } from "../../scripts/install.mjs";

vi.mock("node:net", () => ({ setDefaultAutoSelectFamilyAttemptTimeout: vi.fn() }));

function fakePrompt(answers: string[]) {
	const asked: string[] = [];
	const prompt = vi.fn((question: string) => {
		asked.push(question);
		const next = answers.shift();
		if (next === undefined) throw new Error(`fakePrompt: no answer queued for "${question}"`);
		return Promise.resolve(next);
	});
	return { prompt, asked };
}

function fakeCf(gateway: { id: string }, created = false, workerExists = false) {
	const ensureGateway = vi.fn().mockResolvedValue({ gateway, created });
	const workerExistsFn = vi.fn().mockResolvedValue(workerExists);
	const listAccounts = vi.fn().mockResolvedValue([{ id: "acct-1" }]);
	return { ensureGateway, workerExists: workerExistsFn, listAccounts };
}

function fakeWrangler(existingSecrets: string[] = []) {
	const listSecrets = vi.fn().mockResolvedValue(new Set(existingSecrets));
	const bulkSecrets = vi.fn().mockResolvedValue(undefined);
	const deploy = vi.fn().mockResolvedValue({ stdout: "Deployed", url: "https://iris-lite-dev.example.workers.dev" });
	return { listSecrets, bulkSecrets, deploy };
}

function fakeClaim({ alreadyClaimed = false, link = "https://t.me/my_bot?start=abc123" } = {}) {
	const getSetupStatus = vi.fn().mockResolvedValue({ telegram: { owner: alreadyClaimed ? "claimed" : "unclaimed" } });
	const claimBot = vi.fn().mockResolvedValue({ link });
	const printClaimQr = vi.fn().mockResolvedValue(undefined);
	const pollUntilClaimed = vi.fn().mockResolvedValue({ telegram: { owner: "claimed" } });
	const checkBotToken = vi.fn().mockResolvedValue({ username: "my_bot" });
	return { getSetupStatus, claimBot, printClaimQr, pollUntilClaimed, checkBotToken };
}

const STANDARD_ANSWERS = [
	"cf-tok-1", // Cloudflare API token
	"tg-tok-1", // Telegram bot token
	"anthropic", // model provider
	"anthropic-key-1", // model API key
	"", // model id (default)
];

describe("setNetworkAttemptTimeout", () => {
	it("leaves a timeout the user set via NODE_OPTIONS or a node flag alone, and sets 2000 ms otherwise", () => {
		const flag = "--network-family-autoselection-attempt-timeout=500";
		setNetworkAttemptTimeout({ NODE_OPTIONS: flag }, []);
		setNetworkAttemptTimeout({}, [flag]);
		expect(setDefaultAutoSelectFamilyAttemptTimeout).not.toHaveBeenCalled();

		setNetworkAttemptTimeout({}, []);
		expect(setDefaultAutoSelectFamilyAttemptTimeout).toHaveBeenCalledWith(2000);
	});
});

describe("randomWorkerName", () => {
	it("makes a valid Worker name that differs between calls", () => {
		const names = new Set(Array.from({ length: 30 }, () => randomWorkerName()));
		expect(names.size).toBeGreaterThan(25);
		for (const name of names) expect(name).toMatch(/^iris-lite-[a-z0-9]{6}$/);
	});
});

describe("runInstall", () => {
	it("a fresh run generates both keys, sets every secret, creates the gateway, deploys, and claims the bot", async () => {
		const { prompt } = fakePrompt([...STANDARD_ANSWERS]);
		const cf = fakeCf({ id: "iris-lite" }, true);
		const wrangler = fakeWrangler([]); // no secrets set yet
		const claim = fakeClaim();
		const log = vi.fn();

		const result = await runInstall({ prompt, cf, wrangler, claim, log });

		expect(cf.ensureGateway).toHaveBeenCalledWith("acct-1", "cf-tok-1");
		expect(wrangler.bulkSecrets).toHaveBeenCalledTimes(1);
		const secrets = wrangler.bulkSecrets.mock.calls[0][0];
		expect(secrets).toMatchObject({
			TELEGRAM_BOT_TOKEN: "tg-tok-1",
			IRIS_MODEL_PROVIDER: "anthropic",
			IRIS_MODEL_API_KEY: "anthropic-key-1",
		});
		expect(secrets).toHaveProperty("IRIS_API_TOKEN");
		expect(secrets).toHaveProperty("IRIS_ENCRYPTION_KEY");
		expect(secrets).not.toHaveProperty("IRIS_MODEL"); // left blank, so omitted
		expect(wrangler.deploy).toHaveBeenCalledTimes(1);
		expect(result.created).toBe(true);
		expect(result.apiToken).toBeTypeOf("string");
		expect(result.encryptionKey).toBeTypeOf("string");
		// the claim flow runs, authenticated with the freshly generated token
		expect(claim.getSetupStatus).toHaveBeenCalledWith("https://iris-lite-dev.example.workers.dev", result.apiToken);
		expect(claim.claimBot).toHaveBeenCalledWith("https://iris-lite-dev.example.workers.dev", result.apiToken, undefined, { ownerId: undefined });
		expect(claim.printClaimQr).toHaveBeenCalledWith("https://t.me/my_bot?start=abc123", log);
		expect(claim.pollUntilClaimed).toHaveBeenCalledTimes(1);
		expect(result.claimed).toBe(true);
		// printed once, immediately after generation
		expect(log.mock.calls.some((call) => String(call[0]).includes(result.apiToken as string))).toBe(true);
	});

	it("says the browser and run-code tools are off when the deploy had to leave them out for a Free account", async () => {
		const { prompt } = fakePrompt([...STANDARD_ANSWERS]);
		const wrangler = fakeWrangler([]);
		wrangler.deploy.mockResolvedValue({ stdout: "Deployed", url: "https://iris-lite-dev.example.workers.dev", freePlan: true });
		const log = vi.fn();

		await runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }, true), wrangler, claim: fakeClaim(), log });

		const lines = log.mock.calls.map((call) => String(call[0]));
		expect(lines.some((line) => /Free plan.*browser and run-code tools are off/.test(line))).toBe(true);
		expect(lines.some((line) => line.startsWith("deployed: https://iris-lite-dev.example.workers.dev"))).toBe(true);
	});

	it("does not mention the Free plan after an ordinary deploy", async () => {
		const { prompt } = fakePrompt([...STANDARD_ANSWERS]);
		const log = vi.fn();
		await runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }, true), wrangler: fakeWrangler([]), claim: fakeClaim(), log });
		expect(log.mock.calls.some((call) => /Free plan/.test(String(call[0])))).toBe(false);
	});

	it("names the failed step, the deployed url and the next action when a claim step fails after the deploy", async () => {
		const { prompt } = fakePrompt([...STANDARD_ANSWERS]);
		const claim = fakeClaim();
		claim.getSetupStatus.mockRejectedValue(new TypeError("fetch failed", { cause: { code: "ETIMEDOUT" } }));

		const failure = runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }), wrangler: fakeWrangler([]), claim, log: vi.fn() });

		await expect(failure).rejects.toThrow(/getSetupStatus failed: fetch failed \(ETIMEDOUT\)\. The Worker is already deployed at https:\/\/iris-lite-dev\.example\.workers\.dev but may not be claimed yet\. Open .*\/setup and paste your IRIS_API_TOKEN/);
	});

	it.each(["claimBot", "pollUntilClaimed"] as const)("wraps a %s failure and does not double the trailing period", async (step) => {
		const { prompt } = fakePrompt([...STANDARD_ANSWERS]);
		const claim = fakeClaim();
		claim[step].mockRejectedValue(new Error("boom."));

		const failure = runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }), wrangler: fakeWrangler([]), claim, log: vi.fn() });

		await expect(failure).rejects.toThrow(new RegExp(`^${step} failed: boom\\. The Worker is already deployed at`));
	});

	it("does not wrap a bot token check failure, which happens before anything is deployed", async () => {
		const { prompt } = fakePrompt([...STANDARD_ANSWERS]);
		const claim = fakeClaim();
		claim.checkBotToken.mockRejectedValue(new Error("Telegram rejected the bot token"));

		const failure = runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }), wrangler: fakeWrangler([]), claim, log: vi.fn() });

		await expect(failure).rejects.toThrow("Telegram rejected the bot token");
		await expect(failure).rejects.not.toThrow(/already deployed/);
	});

	/**
	 * The actual regression test: a real live run found that a later step (the coordinator hit
	 * a transient post-deploy propagation delay, but a flaky network or a Telegram API hiccup
	 * are just as capable of it) can fail after a key is generated and set as a secret but
	 * before the old "print at the end" step ever ran - and Cloudflare secrets are write-only,
	 * so that key becomes permanently unrecoverable. Simulates a failure in the very next step
	 * after key generation (gateway creation) and confirms the key still reached the terminal.
	 */
	it("prints a freshly generated key immediately, before any step that could still fail and strand it", async () => {
		const { prompt } = fakePrompt([...STANDARD_ANSWERS]);
		const cf = { ...fakeCf({ id: "iris-lite" }), ensureGateway: vi.fn().mockRejectedValue(new Error("simulated failure right after key generation")) };
		const wrangler = fakeWrangler([]);
		const claim = fakeClaim();
		const log = vi.fn();

		await expect(runInstall({ prompt, cf, wrangler, claim, log })).rejects.toThrow(/simulated failure/);

		expect(log.mock.calls.some((call) => String(call[0]).includes("IRIS_API_TOKEN (save this"))).toBe(true);
		expect(log.mock.calls.some((call) => String(call[0]).includes("IRIS_ENCRYPTION_KEY (save this"))).toBe(true);
	});

	it("skips claiming (already claimed) without calling claimBot again", async () => {
		const { prompt } = fakePrompt([...STANDARD_ANSWERS]);
		const cf = fakeCf({ id: "iris-lite" }, true);
		const wrangler = fakeWrangler([]);
		const claim = fakeClaim({ alreadyClaimed: true });

		const result = await runInstall({ prompt, cf, wrangler, claim, log: vi.fn() });

		expect(claim.getSetupStatus).toHaveBeenCalledTimes(1);
		expect(claim.claimBot).not.toHaveBeenCalled();
		expect(result.claimed).toBe(true);
	});

	describe("a second run (IRIS_API_TOKEN already set, value unreadable)", () => {
		const EXISTING = ["IRIS_API_TOKEN", "IRIS_ENCRYPTION_KEY", "TELEGRAM_BOT_TOKEN"];
		const URL = "https://iris-lite-dev.example.workers.dev";

		it("keeps both keys out of the bulk payload and skips the claim with the exact curl commands when no token is given", async () => {
			const { prompt } = fakePrompt([...STANDARD_ANSWERS, ""]);
			const wrangler = fakeWrangler(EXISTING);
			const claim = fakeClaim();
			const log = vi.fn();

			const result = await runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }, false), wrangler, claim, log });

			const secrets = wrangler.bulkSecrets.mock.calls[0][0];
			expect(secrets).not.toHaveProperty("IRIS_API_TOKEN");
			expect(secrets).not.toHaveProperty("IRIS_ENCRYPTION_KEY");
			expect(result.apiToken).toBeUndefined();
			expect(result.encryptionKey).toBeUndefined();
			expect(result.created).toBe(false);
			expect(result.claimed).toBe(false);
			expect(claim.getSetupStatus).not.toHaveBeenCalled();
			expect(claim.claimBot).not.toHaveBeenCalled();
			const lines = log.mock.calls.map((call) => String(call[0]));
			expect(lines.some((line) => line.includes("IRIS_API_TOKEN (save this"))).toBe(false);
			expect(lines).toContain(`  curl -X POST ${URL}/telegram/claim -H "Authorization: Bearer <IRIS_API_TOKEN>"`);
			expect(lines).toContain(`  curl ${URL}/setup/status -H "Authorization: Bearer <IRIS_API_TOKEN>"`);
		});

		it("runs the status and claim flow with the token the user pastes, and never logs it", async () => {
			const { prompt } = fakePrompt([...STANDARD_ANSWERS, "  old-api-token \n"]);
			const claim = fakeClaim();
			const log = vi.fn();

			const result = await runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }, false), wrangler: fakeWrangler(EXISTING), claim, log });

			expect(claim.getSetupStatus).toHaveBeenCalledWith(URL, "old-api-token");
			expect(claim.claimBot).toHaveBeenCalledWith(URL, "old-api-token", undefined, { ownerId: undefined });
			expect(claim.pollUntilClaimed).toHaveBeenCalledWith(URL, "old-api-token");
			expect(result.claimed).toBe(true);
			expect(result.apiToken).toBeUndefined();
			expect(JSON.stringify(log.mock.calls)).not.toContain("old-api-token");
		});

		it("prints the manual commands instead of failing the run when the pasted token is rejected", async () => {
			const { prompt } = fakePrompt([...STANDARD_ANSWERS, "stale-token"]);
			const claim = fakeClaim();
			claim.getSetupStatus.mockRejectedValue(Object.assign(new Error("unauthorized"), { status: 401 }));
			const log = vi.fn();

			const result = await runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }, false), wrangler: fakeWrangler(EXISTING), claim, log });

			expect(result.claimed).toBe(false);
			expect(claim.claimBot).not.toHaveBeenCalled();
			const lines = log.mock.calls.map((call) => String(call[0]));
			expect(lines.some((line) => line.includes("was not accepted (unauthorized)"))).toBe(true);
			expect(lines).toContain(`  curl ${URL}/setup/status -H "Authorization: Bearer <IRIS_API_TOKEN>"`);
			expect(JSON.stringify(lines)).not.toContain("stale-token");
		});

		it("says the check could not be made (not 'not accepted') on a non-auth failure, and still prints the commands", async () => {
			const { prompt } = fakePrompt([...STANDARD_ANSWERS, "old-api-token"]);
			const claim = fakeClaim();
			claim.getSetupStatus.mockRejectedValue(new Error("non-JSON response after 5 attempt(s)"));
			const log = vi.fn();

			const result = await runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }, false), wrangler: fakeWrangler(EXISTING), claim, log });

			expect(result.claimed).toBe(false);
			const lines = log.mock.calls.map((call) => String(call[0]));
			expect(lines.some((line) => line.includes("was not accepted"))).toBe(false);
			expect(lines.some((line) => line.includes("could not check or claim the bot") && line.includes("non-JSON response"))).toBe(true);
			expect(lines).toContain(`  curl ${URL}/setup/status -H "Authorization: Bearer <IRIS_API_TOKEN>"`);
		});

		it.each([
			["claimBot", (claim: ReturnType<typeof fakeClaim>) => claim.claimBot.mockRejectedValue(new Error("network down"))],
			["pollUntilClaimed", (claim: ReturnType<typeof fakeClaim>) => claim.pollUntilClaimed.mockRejectedValue(new Error("timed out waiting for the bot to be claimed"))],
		])("prints the message and the commands instead of throwing when %s fails on the pasted token", async (_name, fail) => {
			const { prompt } = fakePrompt([...STANDARD_ANSWERS, "old-api-token"]);
			const claim = fakeClaim();
			fail(claim);
			const log = vi.fn();

			const result = await runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }, false), wrangler: fakeWrangler(EXISTING), claim, log });

			expect(result.claimed).toBe(false);
			const lines = log.mock.calls.map((call) => String(call[0]));
			expect(lines).toContain(`  curl -X POST ${URL}/telegram/claim -H "Authorization: Bearer <IRIS_API_TOKEN>"`);
		});

		it("still throws on a claim failure with a freshly generated token", async () => {
			const { prompt } = fakePrompt([...STANDARD_ANSWERS]);
			const claim = fakeClaim();
			claim.claimBot.mockRejectedValue(new Error("boom"));

			await expect(runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }, true), wrangler: fakeWrangler([]), claim, log: vi.fn() })).rejects.toThrow("boom");
		});

		it("does not claim again when the pasted token shows the bot is already claimed", async () => {
			const { prompt } = fakePrompt([...STANDARD_ANSWERS, "old-api-token"]);
			const claim = fakeClaim({ alreadyClaimed: true });

			const result = await runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }, false), wrangler: fakeWrangler(EXISTING), claim, log: vi.fn() });

			expect(claim.claimBot).not.toHaveBeenCalled();
			expect(result.claimed).toBe(true);
		});
	});

	it("workers-ai needs no model API key, and does not prompt for one", async () => {
		const { prompt, asked } = fakePrompt(["cf-tok-1", "tg-tok-1", "workers-ai", ""]);
		const cf = fakeCf({ id: "iris-lite" }, true);
		const wrangler = fakeWrangler([]);
		const claim = fakeClaim();

		const result = await runInstall({ prompt, cf, wrangler, claim, log: vi.fn() });

		expect(asked).toHaveLength(4); // no "API key" prompt for workers-ai
		const secrets = wrangler.bulkSecrets.mock.calls[0][0];
		expect(secrets).not.toHaveProperty("IRIS_MODEL_API_KEY");
		expect(secrets.IRIS_MODEL_PROVIDER).toBe("workers-ai");
		expect(result.created).toBe(true);
	});

	it("rejects an unrecognized model provider before touching Cloudflare or wrangler at all", async () => {
		const { prompt } = fakePrompt(["cf-tok-1", "tg-tok-1", "made-up-provider"]);
		const cf = fakeCf({ id: "iris-lite" });
		const wrangler = fakeWrangler([]);
		const claim = fakeClaim();

		await expect(runInstall({ prompt, cf, wrangler, claim, log: vi.fn() })).rejects.toThrow(/unknown model provider/);
		expect(cf.ensureGateway).not.toHaveBeenCalled();
		expect(wrangler.bulkSecrets).not.toHaveBeenCalled();
	});

	describe("a bad Telegram bot token", () => {
		it.each([
			["a fresh install", []],
			["a re-run on a working install", ["IRIS_API_TOKEN", "IRIS_ENCRYPTION_KEY", "TELEGRAM_BOT_TOKEN"]],
		])("stops before anything is stored or deployed on %s", async (_name, existing) => {
			const { prompt } = fakePrompt([...STANDARD_ANSWERS]);
			const cf = fakeCf({ id: "iris-lite" });
			const wrangler = fakeWrangler(existing);
			const claim = fakeClaim();
			claim.checkBotToken.mockRejectedValue(new Error("Telegram rejected this bot token (Unauthorized)."));

			await expect(runInstall({ prompt, cf, wrangler, claim, log: vi.fn() })).rejects.toThrow("Telegram rejected this bot token");

			expect(claim.checkBotToken).toHaveBeenCalledWith("tg-tok-1");
			expect(cf.ensureGateway).not.toHaveBeenCalled();
			expect(wrangler.bulkSecrets).not.toHaveBeenCalled();
			expect(wrangler.deploy).not.toHaveBeenCalled();
		});

		it("trims a pasted token before checking and storing it", async () => {
			const { prompt } = fakePrompt(["cf-tok-1", "  tg-tok-1 \n", "workers-ai", ""]);
			const wrangler = fakeWrangler([]);
			const claim = fakeClaim();
			await runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }), wrangler, claim, log: vi.fn() });
			expect(claim.checkBotToken).toHaveBeenCalledWith("tg-tok-1");
			expect(wrangler.bulkSecrets.mock.calls[0][0].TELEGRAM_BOT_TOKEN).toBe("tg-tok-1");
		});

		it("is checked in --dry-run too, since it only reads", async () => {
			const { prompt } = fakePrompt([...STANDARD_ANSWERS]);
			const claim = fakeClaim();
			claim.checkBotToken.mockRejectedValue(new Error("Telegram rejected this bot token (Unauthorized)."));
			await expect(runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }), wrangler: fakeWrangler([]), claim, log: vi.fn(), dryRun: true })).rejects.toThrow("rejected");
		});
	});

	describe("Worker name", () => {
		const answers = (...rest: string[]) => ["cf-tok-1", ...rest];

		it("uses iris-lite-dev without asking", async () => {
			const { prompt, asked } = fakePrompt(answers("tg-tok-1", "workers-ai", ""));
			const wrangler = fakeWrangler([]);
			await runInstall({ prompt, cf: fakeCf({ id: "iris-lite" }), wrangler, claim: fakeClaim(), log: vi.fn() });
			expect(asked).toHaveLength(4);
			expect(wrangler.deploy).toHaveBeenCalledWith("acct-1", "cf-tok-1", "iris-lite-dev");
		});

		it("with the default name taken and a no, carries on under a new random name and replaces nothing", async () => {
			const cf = fakeCf({ id: "iris-lite" });
			cf.workerExists.mockResolvedValueOnce(true).mockResolvedValue(false); // the default is taken, the random one is free
			const wrangler = fakeWrangler([]);
			const log = vi.fn();
			const ask = fakePrompt(answers("n", "tg-tok-1", "workers-ai", ""));
			await runInstall({ prompt: ask.prompt, cf, wrangler, claim: fakeClaim(), log, randomName: () => "iris-lite-k3x9qa" });
			expect(ask.asked[1]).toContain("N uses a new random name instead");
			expect(cf.workerExists).toHaveBeenNthCalledWith(1, "acct-1", "cf-tok-1", "iris-lite-dev");
			expect(cf.workerExists).toHaveBeenNthCalledWith(2, "acct-1", "cf-tok-1", "iris-lite-k3x9qa");
			expect(wrangler.listSecrets).toHaveBeenCalledWith("acct-1", "cf-tok-1", "iris-lite-k3x9qa");
			expect(wrangler.bulkSecrets.mock.calls[0]![3]).toBe("iris-lite-k3x9qa");
			expect(wrangler.deploy).toHaveBeenCalledWith("acct-1", "cf-tok-1", "iris-lite-k3x9qa");
			expect(log.mock.calls.some((call) => /"iris-lite-dev" is taken, so this install uses "iris-lite-k3x9qa" instead and replaces nothing/.test(String(call[0])))).toBe(true);
		});

		it("tries another random name when the first one is taken too", async () => {
			const cf = fakeCf({ id: "iris-lite" });
			cf.workerExists.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false);
			const names = ["iris-lite-aaaaaa", "iris-lite-bbbbbb"];
			const wrangler = fakeWrangler([]);
			await runInstall({ prompt: fakePrompt(answers("n", "tg-tok-1", "workers-ai", "")).prompt, cf, wrangler, claim: fakeClaim(), log: vi.fn(), randomName: () => names.shift()! });
			expect(wrangler.deploy).toHaveBeenCalledWith("acct-1", "cf-tok-1", "iris-lite-bbbbbb");
		});

		it("gives up with a pointer to --name if every random name is taken", async () => {
			const cf = fakeCf({ id: "iris-lite" }, false, true); // every name exists
			const wrangler = fakeWrangler([]);
			await expect(runInstall({ prompt: fakePrompt(answers("n")).prompt, cf, wrangler, claim: fakeClaim(), log: vi.fn(), randomName: () => "iris-lite-zzzzzz" })).rejects.toThrow(/could not find a free Worker name.*--name/);
			expect(wrangler.bulkSecrets).not.toHaveBeenCalled();
		});

		it("answering y with the default name still upgrades it", async () => {
			const cf = fakeCf({ id: "iris-lite" }, false, true);
			const wrangler = fakeWrangler(["IRIS_API_TOKEN", "IRIS_ENCRYPTION_KEY"]);
			await runInstall({ prompt: fakePrompt(answers("y", "tg-tok-1", "workers-ai", "", "")).prompt, cf, wrangler, claim: fakeClaim(), log: vi.fn(), randomName: () => { throw new Error("must not ask for a random name"); } });
			expect(wrangler.deploy).toHaveBeenCalledWith("acct-1", "cf-tok-1", "iris-lite-dev");
		});

		it("takes the --name flag", async () => {
			const wrangler = fakeWrangler([]);
			await runInstall({ prompt: fakePrompt(answers("tg-tok-1", "workers-ai", "")).prompt, cf: fakeCf({ id: "iris-lite" }), wrangler, claim: fakeClaim(), log: vi.fn(), workerName: "iris-lite-bob-x" });
			expect(wrangler.bulkSecrets.mock.calls[0]![3]).toBe("iris-lite-bob-x");
			expect(wrangler.deploy).toHaveBeenCalledWith("acct-1", "cf-tok-1", "iris-lite-bob-x");
		});

		it.each(["Iris_Lite", "has space", "a".repeat(64), "-lead", "trail-"])("rejects --name %j before touching the Worker", async (name) => {
			const cf = fakeCf({ id: "iris-lite" });
			await expect(runInstall({ prompt: fakePrompt(answers()).prompt, cf, wrangler: fakeWrangler([]), claim: fakeClaim(), log: vi.fn(), workerName: name })).rejects.toThrow(/invalid Worker name/);
			expect(cf.workerExists).not.toHaveBeenCalled();
		});

		it("asks for the account id when the token does not show exactly one account", async () => {
			const cf = fakeCf({ id: "iris-lite" });
			cf.listAccounts.mockResolvedValue([{ id: "a" }, { id: "b" }]);
			const wrangler = fakeWrangler([]);
			await runInstall({ prompt: fakePrompt(answers("acct-2", "tg-tok-1", "workers-ai", "")).prompt, cf, wrangler, claim: fakeClaim(), log: vi.fn() });
			expect(wrangler.deploy).toHaveBeenCalledWith("acct-2", "cf-tok-1", "iris-lite-dev");
		});

		it("asks before replacing an existing Worker, before the other questions", async () => {
			const stop = fakePrompt(answers("n"));
			const wrangler = fakeWrangler([]);
			await expect(runInstall({ prompt: stop.prompt, cf: fakeCf({ id: "iris-lite" }, false, true), wrangler, claim: fakeClaim(), log: vi.fn(), workerName: "iris-lite-bob-x" })).rejects.toThrow(/already exists - run the installer again with another --name/);
			expect(stop.asked[1]).toContain("already exists on this account");
			expect(stop.asked[1]).toContain("N stops");
			expect(wrangler.bulkSecrets).not.toHaveBeenCalled();

			const go = fakePrompt(answers("y", "tg-tok-1", "workers-ai", "", "")); // last "": skip the existing-token prompt of a re-run
			const wrangler2 = fakeWrangler(["IRIS_API_TOKEN", "IRIS_ENCRYPTION_KEY"]);
			await runInstall({ prompt: go.prompt, cf: fakeCf({ id: "iris-lite" }, false, true), wrangler: wrangler2, claim: fakeClaim(), log: vi.fn() });
			expect(wrangler2.deploy).toHaveBeenCalledTimes(1);
		});
	});

	describe("workerNameFlag", () => {
		it("reads --name <worker> and --name=<worker>", () => {
			expect(workerNameFlag(["--name", "a-b"])).toBe("a-b");
			expect(workerNameFlag(["--name=a-b"])).toBe("a-b");
			expect(workerNameFlag(["--dry-run"])).toBeUndefined();
		});

		it.each([["--name"], ["--name", "--dry-run"], ["--name="]])("throws when the value is missing: %j", (...argv) => {
			expect(() => workerNameFlag(argv)).toThrow("missing value for --name");
		});
	});

	describe("--dry-run", () => {
		it("touches no mutating call, including the claim flow, but still reports what it would do", async () => {
			const { prompt } = fakePrompt([...STANDARD_ANSWERS]);
			const cf = fakeCf({ id: "iris-lite" });
			const wrangler = fakeWrangler([]);
			const claim = fakeClaim();
			const log = vi.fn();

			const result = await runInstall({ prompt, cf, wrangler, claim, log, dryRun: true });

			expect(cf.ensureGateway).not.toHaveBeenCalled();
			expect(wrangler.bulkSecrets).not.toHaveBeenCalled();
			expect(wrangler.deploy).not.toHaveBeenCalled();
			expect(claim.claimBot).not.toHaveBeenCalled();
			expect(wrangler.listSecrets).toHaveBeenCalledTimes(1); // read-only, fine to still check
			expect(result.dryRun).toBe(true);
			expect(log.mock.calls.some((call) => String(call[0]).includes("--dry-run"))).toBe(true);
		});
	});
});

describe("runInstall and the Iris Bot", () => {
	const answers = ["cf-tok-1", "", "", ""]; // Enter at the token, then workers-ai and the default model

	it("does not create a bot in a dry run", async () => {
		const irisBot = { createBotWithIrisBot: vi.fn() };
		const claim = fakeClaim();
		const result = await runInstall({ prompt: fakePrompt([...answers]).prompt, cf: fakeCf({ id: "iris-lite" }), wrangler: fakeWrangler(), claim, log: vi.fn(), dryRun: true, irisBot });
		expect(irisBot.createBotWithIrisBot).not.toHaveBeenCalled();
		expect(claim.checkBotToken).not.toHaveBeenCalled();
		expect(result.secretsToSet).toContain("TELEGRAM_BOT_TOKEN");
	});

	it("keeps the current bot when Enter is pressed on an upgrade", async () => {
		const irisBot = { createBotWithIrisBot: vi.fn() };
		const wrangler = fakeWrangler(["TELEGRAM_BOT_TOKEN", "IRIS_API_TOKEN", "IRIS_ENCRYPTION_KEY"]);
		await runInstall({ prompt: fakePrompt([...answers, ""]).prompt, cf: fakeCf({ id: "iris-lite" }), wrangler, claim: fakeClaim(), log: vi.fn(), irisBot });
		expect(irisBot.createBotWithIrisBot).not.toHaveBeenCalled();
		expect(wrangler.bulkSecrets.mock.calls[0]![0]).not.toHaveProperty("TELEGRAM_BOT_TOKEN");
	});
});

describe("runInstall on a Worker set up from /setup", () => {
	it("keeps its bot and does not add an encryption key", async () => {
		const irisBot = { createBotWithIrisBot: vi.fn() };
		const wrangler = fakeWrangler(["IRIS_API_TOKEN"]);
		await runInstall({ prompt: fakePrompt(["cf-tok-1", "", "", "", ""]).prompt, cf: fakeCf({ id: "iris-lite" }), wrangler, claim: fakeClaim(), log: vi.fn(), irisBot });
		expect(irisBot.createBotWithIrisBot).not.toHaveBeenCalled();
		const secrets = wrangler.bulkSecrets.mock.calls[0]![0];
		expect(secrets).not.toHaveProperty("IRIS_ENCRYPTION_KEY");
		expect(secrets).not.toHaveProperty("TELEGRAM_BOT_TOKEN");
	});
});

describe("runInstall with a bot the gateway saw being created", () => {
	it("makes that person the owner, with no Start link to wait for", async () => {
		const irisBot = { createBotWithIrisBot: vi.fn().mockResolvedValue({ botToken: "t", ownerId: 42 }) };
		const claim = fakeClaim();
		claim.claimBot.mockResolvedValue({ owner: "claimed", link: "https://t.me/my_bot" });
		await runInstall({ prompt: fakePrompt(["cf-tok-1", "", "", ""]).prompt, cf: fakeCf({ id: "iris-lite" }), wrangler: fakeWrangler([]), claim, log: vi.fn(), irisBot });
		expect(claim.claimBot.mock.calls[0]![3]).toEqual({ ownerId: 42 });
		expect(claim.pollUntilClaimed).not.toHaveBeenCalled();
	});
});
