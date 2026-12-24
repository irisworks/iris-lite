---
title: Browser Use
description: A second, cloud browser for sites that refuse Cloudflare's.
---

# Browser Use

Some sites refuse Cloudflare's browser, which identifies itself as a bot. With a
[Browser Use](https://browser-use.com) API key, the `browser` tool can also run on
their cloud browser with a residential proxy. It is optional and off by default.

In Telegram, send `/browser` (Iris also offers this for a site known to block, such as swiggy.com, or when
one blocks it). It
sends a link, good once for 10 minutes, to a page with the sign-up steps and a
box for the key. Without Telegram, use the API:

```bash
curl -X PUT "$URL/config/browser" -H "$AUTH" -d '{"apiKey":"bu_...","country":"in"}'
curl -X DELETE "$URL/config/browser" -H "$AUTH"   # back to Cloudflare's browser
```

`country` is the proxy's two-letter country code; it defaults to `in`. The
`browser` and `LOADER` bindings are still required.

## Which browser runs

1. The site list is checked first. A site listed as needing Browser Use goes there.
2. A task already on a browser stays on it, so it keeps its page and login.
3. Otherwise a listed Cloudflare site uses Cloudflare, and for an unknown site the
   agent's judgement decides: a complex task (login, checkout, many steps) goes to
   Browser Use, a simple one to Cloudflare.

The list learns by itself: a site that works on Cloudflare is recorded, and one
that answers with a 403 or 429 refusal is moved to Browser Use. It starts with
`swiggy.com`. Refusals are recognised from Chrome's error page in the text a step
returns, so this can miss one. `DELETE /config/browser` also clears the list.
A task's browser is forgotten after 15 idle minutes.

## Logins and handing over

Browser Use sessions share one saved profile on your account, so a login is
kept for next time. For an OTP, password or CAPTCHA the agent can send a live
link to your private Telegram chat (`browser_live_view`); the model never sees
the link. Group chats browse without the profile. `DELETE /config/browser` also
deletes the profile (`profileDeleted: false` means delete it in their
dashboard); changing to another key starts a new one and leaves the old. Two
conversations browsing at once share the profile, and one may overwrite a login
the other saved.

## Cost

Browser Use charges for browser time and proxy data, until the session is stopped.
The agent has a `stop_browser` tool for when a task is done. A session with no
browser call for 15 minutes is stopped for it, and none lasts over 240 minutes.
Deleting a conversation stops its session.

Using a site this way may be against its terms, and can get an account flagged.
