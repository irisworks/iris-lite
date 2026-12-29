# Iris gateway

A small Cloudflare Worker that lets a customer create their own Telegram bot **without BotFather**. The installer (`node scripts/install.mjs`) and the `/kit` page talk to it. It runs once, on the company's Cloudflare account, behind one Telegram manager bot (the "Iris Bot").

It is **not** part of the `@irisworks/iris-lite` npm package. Customers never deploy it.

## How a bot gets created

1. The installer (or `/kit`) sends `POST /bot-requests` with a bot name and an optional username. The gateway answers with a request id, a pickup secret, the chosen username and a `https://t.me/newbot/...` Create link.
2. The customer opens the link in Telegram and taps **Create**, without editing the name or username. The bot belongs to their own Telegram account.
3. Telegram tells the gateway (`managed_bot` update) and the gateway notes the new bot's id.
4. The installer polls `GET /bot-requests/:id` with the pickup secret and receives the token **once**: the gateway fetches it from Telegram at that moment and never stores it. A second pickup gets 404. A request expires after 15 minutes, and at most 500 are held at once.

**Only tap a Create link that your own installer or `/kit` page showed you.** Whoever made a link receives the token of the bot created through it, and the gateway cannot tell who taps it.

The customer's Iris Lite Worker, secrets and model keys stay on their own Cloudflare account. The gateway never sees them.

A customer's `/setup` page calls the two `/bot-requests` routes from the browser, so they allow any origin.

## What the company holds

The Iris Bot stays the **manager** of every bot it creates, so it can fetch any of those bots' tokens later. Tell customers this plainly. Customers who don't want that can paste a BotFather token into the installer instead; the gateway is optional.

## Limits

Per IPv4 address or IPv6 /64: 5 creates a minute and 10 a day; 60 polls a minute. Across everyone: 200 creates a day. Over a limit the gateway answers `429` with a `retry-after` header. The Telegram webhook is not limited.

## Deploy (once, by the company)

1. In BotFather, create the Iris Bot and turn on bot management in its settings (`getMe` should then show `can_manage_bots: true`).
2. Set `MANAGER_BOT_USERNAME` in `wrangler.jsonc` to its username.
3. From this folder: `npm ci && npx wrangler deploy`.
4. Set the two secrets with `npx wrangler secret put <NAME>`:
   - `MANAGER_BOT_TOKEN`: the Iris Bot's token.
   - `TELEGRAM_WEBHOOK_SECRET`: a long random string.
5. Point Telegram at it: call `setWebhook` with `https://<worker>/telegram/webhook`, the same string as `secret_token`, and `allowed_updates` set to `["managed_bot","message"]`. `getWebhookInfo` should then show no error.
6. Check `GET /health`, open `/kit`, and run one bot creation end to end.

The default address in `scripts/install/irisbot.mjs` is the company's deployment; set `IRIS_GATEWAY_URL` to use another.

The company's deployment runs at `https://gateway.irisflow.me` with the Iris Bot `@irisworks_bot`. `MANAGER_BOT_USERNAME` is only that bot's public name. The bot's token and the webhook secret are Worker secrets set with `wrangler secret put`; nothing secret belongs in this repo, in `wrangler.jsonc` or in a commit.

## Develop

```
npm ci
npm run typecheck
npm test
npx wrangler deploy --dry-run
```

## Not included

No invite codes yet, no alerting, and no way to delete a managed bot through the gateway.
