// The company's Iris gateway. IRIS_GATEWAY_URL overrides it (for tests, or a self-hosted gateway).
const DEFAULT_GATEWAY = "https://iris-gateway.rohit-70a.workers.dev";

/**
 * Creates the customer's Telegram bot through the Iris gateway instead of BotFather, and returns its token.
 * The person only taps one link and Create; the manager bot's token stays inside the gateway, which hands this
 * installer the new bot's token once, after the bot exists. Network trouble while waiting is retried, not fatal.
 */
export async function createBotWithIrisBot({
	prompt,
	log,
	gatewayUrl = process.env.IRIS_GATEWAY_URL || DEFAULT_GATEWAY,
	fetchImpl = fetch,
	sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	pollMs = 3000,
	timeoutMs = 3 * 60_000,
	now = Date.now,
}) {
	const name = (await prompt("Bot name shown in Telegram [Iris Lite]: ")).trim() || "Iris Lite";
	let response;
	let created;
	// A refused username (already taken on Telegram, or not allowed) is asked for again here, not at Telegram's Create box.
	for (let attempt = 1; ; attempt++) {
		const botUsername = (await prompt("Bot username - must end in bot, like acme_iris_bot (press Enter to have one picked): ")).trim();
		try {
			response = await fetchImpl(`${gatewayUrl}/bot-requests`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ name, ...(botUsername ? { botUsername } : {}) }),
				signal: AbortSignal.timeout(10_000),
			});
		} catch (error) {
			throw new Error(`could not reach the Iris gateway at ${gatewayUrl} (${error.message}). Check your internet connection, or run the installer again and paste a BotFather token instead. Nothing was changed.`);
		}
		// An error page from in front of the gateway is not JSON; the status below still says what happened.
		created = await response.json().catch(() => ({}));
		if (response.ok && created.id) break;
		if (response.status === 429) {
			const wait = Number(response.headers?.get?.("retry-after"));
			throw new Error(`the Iris gateway is getting too many requests from this address. ${wait > 0 ? `Try again in about ${wait} seconds.` : "Try again in a few minutes."} Nothing was changed.`);
		}
		const usernameProblem = botUsername && (response.status === 409 || (response.status === 400 && /username/i.test(created.error ?? "")));
		if (!usernameProblem || attempt >= 5) throw new Error(`the Iris gateway refused the request: ${created.error ?? response.status}. Nothing was changed.`);
		log(`${created.error ?? "that username cannot be used"}. Try another one.`);
	}

	log(`Open this link in Telegram and tap Create (no BotFather needed):\n  ${created.createLink}\nDon't change the name or username in Telegram - just tap Create.\nWaiting for you to tap Create ...`);

	// Past this point the bot may exist even though the installer never got its token.
	const recover = `If @${created.botUsername} was created, copy its token from @BotFather (/mybots) and paste it when you run the installer again. Nothing was changed on Cloudflare.`;
	let lastError = "";
	const deadline = now() + timeoutMs;
	while (now() < deadline) {
		await sleep(pollMs);
		let poll;
		let body;
		try {
			poll = await fetchImpl(`${gatewayUrl}/bot-requests/${created.id}`, { headers: { authorization: `Bearer ${created.pickupSecret}` }, signal: AbortSignal.timeout(10_000) });
			body = await poll.json();
		} catch {
			continue; // a dropped connection to the gateway: look again
		}
		if (poll.status === 404) throw new Error(`the bot request expired or was already used. ${recover}`);
		if (poll.status === 429) {
			lastError = "too many requests";
			await sleep(Math.min(Number(poll.headers.get("retry-after")) || 0, 60) * 1000);
			continue;
		}
		if (!poll.ok) {
			lastError = `${poll.status} ${body.error ?? ""}`.trim();
			if (poll.status < 500) throw new Error(`the Iris gateway refused the status check: ${lastError}. ${recover}`);
			continue;
		}
		lastError = "";
		if (body.status === "failed") throw new Error(`the Iris gateway could not get the new bot's token. ${recover}`);
		if (body.status === "ready" && body.botToken) {
			log(`bot @${created.botUsername} created through the Iris Bot. If setup fails later, copy its token from @BotFather (/mybots) and paste it on the next run.`);
			return body.botToken;
		}
	}
	throw new Error(`timed out: no new bot arrived${lastError ? ` (last gateway error: ${lastError})` : " - did you change the name or username in Telegram?"}. ${recover}`);
}
