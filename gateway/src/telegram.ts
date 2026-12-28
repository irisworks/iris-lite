export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** The two Bot API calls the gateway makes as the manager bot. */
export class ManagerBot {
	constructor(
		private readonly token: string,
		private readonly doFetch: FetchLike,
		private readonly attempts = 4,
		private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	) {}

	async #call<T>(method: string, params: Record<string, unknown>): Promise<T> {
		let response: Response | undefined;
		for (let attempt = 1; !response; attempt++) {
			try {
				response = await this.doFetch(`https://api.telegram.org/bot${this.token}/${method}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(params),
				});
			} catch (error) {
				// A dropped connection is retried; a reply from Telegram, even an error, is not.
				if (attempt >= this.attempts) throw error;
				await this.sleep(1000 * attempt);
			}
		}
		const body = (await response.json()) as { ok: boolean; result?: T; description?: string };
		if (!body.ok || body.result === undefined) throw new Error(`Telegram ${method} failed: ${body.description ?? response.status}`);
		return body.result;
	}

	/** The token of a bot this manager bot created. `botId` is the managed bot's own user id. */
	getManagedBotToken(botId: number): Promise<string> {
		return this.#call<string>("getManagedBotToken", { user_id: botId });
	}

	async sendMessage(chatId: number, text: string): Promise<void> {
		await this.#call("sendMessage", { chat_id: chatId, text });
	}
}
