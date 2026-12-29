---
title: Iris Lite - Deploy button
description: Screen-by-screen walkthrough of the no-terminal Cloudflare install.
---

# Deploy button walkthrough

The [Deploy to Cloudflare button](../README.md) is the
no-terminal install: no `node`, no `wrangler`, nothing typed. Prefer a
terminal? See [the installer script](iris-lite-install#the-script) instead - this page
covers the button.

1. **Sign in.** Cloudflare asks you to sign in (or create an account), then
   GitHub. Both are one-time; your next deploy (a push to the repo this
   creates) skips straight to redeploying.
2. **Choose where it goes.** You pick a GitHub account/org and a repo name.
   The button forks `template/` as the new repo's root - nothing
   else from this project comes with it.
3. **Fill in the form.** One field, `IRIS_API_TOKEN`: your Iris password. Choose a
   strong one, or run `openssl rand -base64 32` and paste the result. Keep it: you
   type it once more in step 5. Stored secrets are encrypted with a key derived
   from it, so changing it later makes them unreadable.
4. **Deploy.** Cloudflare builds and deploys the Worker, with its Durable
   Objects and migrations already wired up - nothing else to configure. On a
   Cloudflare Free account the browser and run-code tools are left out
   automatically, because they need the Workers Paid plan; the build log says so.
5. **Finish setup.** The build log ends with your `.workers.dev/setup` address;
   open it (or click **Visit** on the Worker's **Overview** page, then **Finish
   setup**). Enter your password, optionally choose a model (Foundry also asks for its
   endpoint and deployment ID, Bedrock for its Region; the default,
   `workers-ai`, needs no key), and click **Create my bot**. Tap **Create** in
   Telegram, then **come back to the `/setup` tab**: it saves the bot's token and
   makes you the owner.
6. **Talk to it.** Open your new bot from that page, press **Start** and send a
   message. A later push to the repo this created redeploys automatically,
   without losing the setup.

The Iris Bot that creates your bot stays its manager, so it can fetch the bot's
token later. To use a BotFather bot instead, set the `TELEGRAM_BOT_TOKEN` secret
on the Worker before step 5; `/setup` then shows a Start link.

Something not working? [`GET /setup/status`](iris-lite.md) (same bearer
token) reports what's configured and what's missing, in plain words.
