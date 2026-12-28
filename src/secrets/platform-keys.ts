import { Buffer } from "node:buffer";
import { hkdfSync } from "node:crypto";
import type { Env } from "../env";

/** Where `/setup` saves the bot token, for a deploy that has no `TELEGRAM_BOT_TOKEN` variable. */
export const TELEGRAM_BOT_TOKEN_SECRET = "TELEGRAM-BOT-TOKEN";

/**
 * `IRIS_ENCRYPTION_KEY` if the deploy set one, else a key derived from `IRIS_API_TOKEN`, so the Deploy button needs one
 * field only. Changing the token then makes the stored secrets unreadable.
 */
export function encryptionKey(env: Pick<Env, "IRIS_API_TOKEN" | "IRIS_ENCRYPTION_KEY">): string {
	if (env.IRIS_ENCRYPTION_KEY || !env.IRIS_API_TOKEN) return env.IRIS_ENCRYPTION_KEY ?? "";
	return Buffer.from(hkdfSync("sha256", env.IRIS_API_TOKEN, "", "iris-lite encryption key", 32)).toString("base64");
}

export async function telegramBotToken(env: Env): Promise<string | undefined> {
	return env.TELEGRAM_BOT_TOKEN || (await env.IRIS_WORKSPACE.getByName("workspace").getSecret(TELEGRAM_BOT_TOKEN_SECRET));
}
