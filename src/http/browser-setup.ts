// GET /browser/setup: the page where the owner pastes a Browser Use key, reached from a link Iris sends to their
// private Telegram chat. It is open (no bearer token), so every change needs the link's one-time token. The token
// sits after the "#", which browsers never send, so it stays out of request logs.
import type { Env } from "../env";
import { errorResponse } from "./errors";
import { readCapped } from "./body";
import { removeBrowserKey, saveBrowserKey } from "./config-routes";

export const BROWSER_SETUP_PATH = "/browser/setup";

export async function browserSetup(request: Request, env: Env, id: string, fetcher: typeof fetch = fetch): Promise<Response> {
	if (request.method === "GET" || request.method === "HEAD") return page();
	if (request.method !== "POST") return errorResponse(405, "method_not_allowed", "use GET or POST", id);

	// The route is open, so the body is capped before anything reads it.
	const bytes = await readCapped(request, 4096);
	if (!bytes) return errorResponse(413, "too_large", "request body is too large", id);
	let body: { token?: unknown; apiKey?: unknown; remove?: unknown } | null;
	try {
		body = JSON.parse(new TextDecoder().decode(bytes)) as typeof body;
	} catch {
		return errorResponse(400, "bad_request", "invalid JSON body", id);
	}
	const workspace = env.IRIS_WORKSPACE.getByName("workspace");
	const token = typeof body?.token === "string" ? body.token : "";
	const expired = () => errorResponse(401, "link_expired", "This link has expired or was already used. Send /browser to Iris for a new one.", id);
	if (!(await workspace.checkBrowserSetupToken(token))) return expired();

	if (body?.remove === true) {
		if (!(await workspace.useBrowserSetupToken(token))) return expired();
		return Response.json({ configured: false, ...(await removeBrowserKey(env)) });
	}
	const apiKey = typeof body?.apiKey === "string" ? body.apiKey.trim() : "";
	if (!apiKey) return errorResponse(400, "bad_request", "Paste your Browser Use API key.", id);
	// A wrong key is reported here, and leaves the link usable for another try.
	const check = await fetcher("https://api.browser-use.com/api/v4/browsers?pageSize=1", { headers: { "X-Browser-Use-API-Key": apiKey } }).catch(() => undefined);
	if (!check?.ok) {
		const refused = check?.status === 401 || check?.status === 403;
		return errorResponse(refused ? 400 : 502, "bad_key", refused ? "Browser Use did not accept that key." : "Could not reach Browser Use. Try again.", id);
	}
	if (!(await workspace.useBrowserSetupToken(token))) return expired();
	await saveBrowserKey(env, apiKey);
	return Response.json({ configured: true });
}

function page(): Response {
	const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
	return new Response(html(nonce), {
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
			"X-Frame-Options": "DENY",
			"X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer",
			"Cache-Control": "no-store",
		},
	});
}

const html = (nonce: string) => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Iris: stronger browser</title>
<style nonce="${nonce}">
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 32rem; margin: 2rem auto; padding: 0 1rem; color: #1a1a1a; }
  input { width: 100%; padding: 0.6rem; font-size: 1rem; box-sizing: border-box; margin: 0.5rem 0 1rem; }
  button { padding: 0.6rem 1.2rem; font-size: 1rem; cursor: pointer; margin-right: 0.5rem; }
  .error { color: #b00020; }
  .done { color: #087f23; }
</style>
</head>
<body>
<h1>Stronger browser for Iris</h1>
<p>Some websites block Iris's basic browser. With your own Browser Use key, Iris can use theirs for those sites.</p>
<ol>
  <li>Sign up at <a href="https://browser-use.com" target="_blank" rel="noopener">browser-use.com</a> with <b>Google or GitHub</b>. That gives $1 of free credit; email sign-up gives none.</li>
  <li>Create an API key in their dashboard.</li>
  <li>Paste it below and press Save.</li>
</ol>
<form id="f">
  <label for="key">Browser Use API key</label>
  <input id="key" type="password" autocomplete="off">
  <button type="submit">Save</button>
  <button type="button" id="remove">Turn it off</button>
</form>
<p id="result" role="status"></p>
<p>Browser Use bills you: about $0.06 per browser hour plus $5 per GB of data, at the time of writing. Using a site this way may be against its terms. Turning it off also deletes the logins saved there.</p>
<script nonce="${nonce}">
const result = document.getElementById("result");
const say = (cls, text) => { result.className = cls; result.textContent = text; };
if (!location.hash.slice(1)) say("error", "Open this page from the link Iris sent you. Send /browser to get one.");

async function send(body, done) {
  say("", "Checking…");
  const token = location.hash.slice(1); // read now: a newer link may have reused this tab
  try {
    const res = await fetch("/browser/setup", { method: "POST", body: JSON.stringify({ token, ...body }) });
    const answer = await res.json();
    if (!res.ok) throw new Error(answer.error?.message || res.statusText);
    document.getElementById("key").value = "";
    say(answer.profileDeleted === false ? "error" : "done", answer.profileDeleted === false ? "Turned off, but the saved logins could not be deleted. Delete the profile in your Browser Use dashboard." : done);
  } catch (err) {
    say("error", err instanceof Error ? err.message : String(err));
  }
}
document.getElementById("f").addEventListener("submit", (e) => {
  e.preventDefault();
  send({ apiKey: document.getElementById("key").value }, "Saved. Go back to Telegram and ask Iris to try again.");
});
document.getElementById("remove").addEventListener("click", () => send({ remove: true }, "Turned off. Iris uses only its basic browser now."));
</script>
</body>
</html>`;
