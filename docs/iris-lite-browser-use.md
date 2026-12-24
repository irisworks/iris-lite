---
title: Browser Use
description: A second, cloud browser for sites that refuse Cloudflare's.
---

# Browser Use

Some sites refuse Cloudflare's browser, which identifies itself as a bot. With a
[Browser Use](https://browser-use.com) API key, the `browser` tool runs on their
cloud browser with a residential proxy instead. It is optional and off by default.

```bash
curl -X PUT "$URL/config/browser" -H "$AUTH" -d '{"apiKey":"bu_...","country":"in"}'
curl -X DELETE "$URL/config/browser" -H "$AUTH"   # back to Cloudflare's browser
```

`country` is the proxy's two-letter country code; it defaults to `in`. The
`browser` and `LOADER` bindings are still required.

## Cost

Browser Use charges for browser time and proxy data, until the session is stopped.
The agent has a `stop_browser` tool for when a task is done. A session with no
browser call for 15 minutes is stopped for it, and none lasts over 240 minutes.
Deleting a conversation stops its session.

Using a site this way may be against its terms, and can get an account flagged.
