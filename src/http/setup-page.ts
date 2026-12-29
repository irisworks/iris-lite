// GET /setup: the no-terminal equivalent of scripts/install/claim.mjs - a
// browser page that asks for the API token, then drives the same
// POST /telegram/claim and GET /setup/status routes the terminal installer
// already uses. Open (no bearer gate on the page itself - it's static markup
// with no secrets); every API call the page makes still goes through the
// real bearer gate, with the user pasting their own token into the form.
//
// Rough edge, documented in docs/plans/iris-lite-m3.3-plan.md: shows the
// t.me link as large, clickable, copyable text rather than a rendered QR
// code - a correct, fully-working no-terminal claim, just without the QR
// bitmap this ticket also asked for.
const DEFAULT_GATEWAY = "https://gateway.irisflow.me";

export function setupPage(gatewayUrl?: string): Response {
	const gateway = new URL(gatewayUrl || DEFAULT_GATEWAY).origin;
	// A fresh nonce per response: the page's one inline <style nonce="${nonce}"> and <script nonce="${nonce}"> are the only code allowed to run.
	const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
	return new Response(html(nonce, gateway), {
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self' ${gateway}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
			"X-Frame-Options": "DENY",
			"X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer",
			"Cache-Control": "no-store",
		},
	});
}

/** `GET /`: says the deploy worked and what to do next. Static, with no script. */
export function welcomePage(): Response {
	const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
	return new Response(
		`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Iris is deployed</title>
<style nonce="${nonce}">
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 32rem; margin: 3rem auto; padding: 0 1rem; color: #1a1a1a; }
  a { display: inline-block; padding: 0.7rem 1.4rem; background: #2563eb; color: #fff; border-radius: 0.4rem; text-decoration: none; }
</style></head>
<body>
<h1>Your Iris is deployed</h1>
<p><b>Next:</b> create your Telegram bot and connect it. Have the password (<code>IRIS_API_TOKEN</code>) you chose at deploy time ready.</p>
<p><a href="/setup">Finish setup</a></p>
</body></html>`,
		{
			headers: {
				"Content-Type": "text/html; charset=utf-8",
				"Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
				"X-Frame-Options": "DENY",
				"X-Content-Type-Options": "nosniff",
				"Referrer-Policy": "no-referrer",
				"Cache-Control": "no-store",
			},
		},
	);
}

const html = (nonce: string, gateway: string) => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>iris-lite setup</title>
<style nonce="${nonce}">
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 32rem; margin: 3rem auto; padding: 0 1rem; color: #1a1a1a; }
  input, select { width: 100%; padding: 0.6rem; font-size: 1rem; box-sizing: border-box; margin: 0.5rem 0 1rem; }
  button { padding: 0.6rem 1.2rem; font-size: 1rem; cursor: pointer; }
  .link { word-break: break-all; font-size: 1.1rem; padding: 1rem; background: #f3f3f3; border-radius: 0.4rem; }
  .error { color: #b00020; }
  .done { color: #087f23; }
  #result { margin-top: 1.5rem; }
  #steps li { color: #777; }
  #steps li.now { color: #1a1a1a; font-weight: 600; }
</style>
</head>
<body>
<h1>Set up your Iris</h1>
<ol id="steps">
  <li class="now">Enter your password</li>
  <li>Create your Telegram bot</li>
  <li>Press Start in Telegram</li>
</ol>
<p>Paste the <code>IRIS_API_TOKEN</code> you chose at deploy time.</p>
<form id="f">
  <label for="token">IRIS_API_TOKEN</label>
  <input id="token" type="password" autocomplete="off" required>
  <button type="submit">Continue</button>
</form>
<div id="create" hidden>
  <label for="provider">AI model</label>
  <select id="provider">
    <option value="workers-ai">Cloudflare Workers AI (no key needed)</option>
    <option value="anthropic">Anthropic</option>
    <option value="openai">OpenAI</option>
    <option value="azure-foundry">Azure AI Foundry</option>
    <option value="amazon-bedrock">Amazon Bedrock</option>
  </select>
  <div id="foundry" hidden>
    <label for="baseUrl">Foundry endpoint URL</label>
    <input id="baseUrl" type="url" autocomplete="off" placeholder="https://NAME.cognitiveservices.azure.com/openai/v1">
  </div>
  <div id="bedrock" hidden>
    <label for="region">AWS Region of the API key</label>
    <input id="region" type="text" autocomplete="off" placeholder="us-east-1">
  </div>
  <div id="modelBox" hidden>
    <label for="model">Model or deployment ID (Bedrock: optional in US Regions)</label>
    <input id="model" type="text" autocomplete="off">
  </div>
  <label for="key">API key (not needed for Workers AI)</label>
  <input id="key" type="password" autocomplete="off">
  <button id="go" type="button">Create my bot</button>
</div>
<div id="result"></div>
<script nonce="${nonce}">
const form = document.getElementById("f");
const result = document.getElementById("result");
const GATEWAY = ${JSON.stringify(gateway)};

async function api(path, token, init) {
  const res = await fetch(path, { ...init, headers: { ...init?.headers, Authorization: "Bearer " + token } });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error?.message || res.statusText);
  return body;
}

const create = document.getElementById("create");
const note = (cls, text) => {
  const p = document.createElement("p");
  p.className = cls;
  p.textContent = text;
  result.replaceChildren(p);
};
const fail = (err) => note("error", err instanceof Error ? err.message : String(err));
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const json = (method, body) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

// A t.me link under a line of text. False for any other address.
function showLink(text, link) {
  const intro = document.createElement("p");
  intro.textContent = text;
  const box = document.createElement("p");
  box.className = "link";
  const a = document.createElement("a");
  a.textContent = String(link);
  if (!["https://t.me/", "https://telegram.me/"].some((p) => a.textContent.startsWith(p))) {
    note("error", "Unexpected claim link");
    return false;
  }
  a.href = a.textContent;
  a.target = "_blank";
  a.rel = "noopener";
  box.append(a);
  result.replaceChildren(intro, box);
  return true;
}

// Shows only the fields the chosen provider needs.
const value = (id) => document.getElementById(id).value.trim();
function showFields() {
  const provider = value("provider");
  document.getElementById("foundry").hidden = provider !== "azure-foundry";
  document.getElementById("bedrock").hidden = provider !== "amazon-bedrock";
  document.getElementById("modelBox").hidden = provider !== "azure-foundry" && provider !== "amazon-bedrock";
}
document.getElementById("provider").onchange = showFields;

let poll;
let current;
// Highlights step n (1 to 3); 4 means all done.
const step = (n) => document.querySelectorAll("#steps li").forEach((li, i) => { li.className = i === n - 1 ? "now" : ""; });
async function claim(token, ownerId) {
  step(3);
  const claimed = await api("/telegram/claim", token, ownerId ? json("POST", { ownerId }) : { method: "POST" });
  if (claimed.owner === "claimed") {
    if (showLink("All set! You are the owner. Open your bot and press Start:", claimed.link)) step(4);
    return;
  }
  const { link } = claimed;
  if (!showLink("Open this link in Telegram and press Start to finish:", link)) return;
  const waiting = document.createElement("p");
  waiting.id = "poll";
  waiting.textContent = "Waiting for you to press Start…";
  result.append(waiting);
  poll = setInterval(async () => {
    try {
      const s = await api("/setup/status", token);
      if (s.telegram.owner === "claimed") {
        clearInterval(poll);
        step(4);
        waiting.className = "done";
        waiting.textContent = "All set! Send your bot a message. This page can be closed.";
      }
    } catch { /* a transient poll failure is not fatal - it just tries again */ }
  }, 3000);
}

async function createBot(token) {
  const provider = value("provider");
  const apiKey = value("key");
  const changed = provider !== current;
  if (changed && provider && provider !== "workers-ai" && !apiKey) throw new Error("Paste your API key, or choose Workers AI.");
  const extra = {};
  const fields = provider === "azure-foundry" ? ["baseUrl", "model"] : provider === "amazon-bedrock" ? ["region", "model"] : [];
  for (const field of fields) if (value(field)) extra[field] = value(field);
  if (changed && provider === "azure-foundry" && !(extra.baseUrl && extra.model)) throw new Error("Foundry also needs the endpoint URL and the deployment ID.");
  if (changed && provider === "amazon-bedrock" && !extra.region) throw new Error("Bedrock also needs the AWS Region of your key.");
  // The default Bedrock model is a US inference profile.
  if (changed && provider === "amazon-bedrock" && !extra.model && !extra.region.startsWith("us-")) throw new Error("Outside US Regions, also enter a model ID.");
  if (provider && (changed || apiKey || Object.keys(extra).length)) {
    const saved = await api("/config/model", token, json("PUT", { provider, ...(apiKey ? { apiKey } : {}), ...extra }));
    // Saved, but unusable (a bad Region, say): stop before making a bot that cannot answer.
    if (saved.source === "missing") {
      current = undefined; // the server kept it, so the next click must save again
      throw new Error("That model setup is not usable. Check the key, endpoint and Region.");
    }
  }
  note("", "Asking for a new bot…");
  const res = await fetch(GATEWAY + "/bot-requests", json("POST", { name: "Iris Lite" }));
  const made = await res.json();
  if (!res.ok) throw new Error(made.error || "The bot could not be requested.");
  if (!showLink("Open this link, tap Create (do not change the name or username), then COME BACK TO THIS TAB to finish.", made.createLink)) return;
  for (let i = 0; i < 200; i++) {
    await sleep(3000);
    let r, body;
    try {
      r = await fetch(GATEWAY + "/bot-requests/" + encodeURIComponent(made.id), { headers: { Authorization: "Bearer " + made.pickupSecret } });
      body = await r.json();
    } catch { continue; }
    if (r.status === 404) throw new Error("The request expired. Click Create my bot again.");
    if (body.status !== "ready" || !body.botToken) continue;
    // The gateway hands the token over once, so saving it is retried.
    for (let attempt = 1; ; attempt++) {
      try {
        await api("/secrets/TELEGRAM-BOT-TOKEN", token, json("PUT", { value: body.botToken, proxyOnly: true }));
        break;
      } catch (err) {
        if (attempt >= 5) throw new Error("The bot was created but could not be saved. Delete it in BotFather and try again.");
        await sleep(2000);
      }
    }
    create.hidden = true;
    await claim(token, body.ownerId);
    return;
  }
  throw new Error("Timed out waiting for Create. Click Create my bot again.");
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  clearInterval(poll);
  const token = document.getElementById("token").value;
  note("", "Checking…");
  create.hidden = true;
  try {
    const status = await api("/setup/status", token);
    if (status.telegram.owner === "claimed") {
      step(4);
      return note("done", "Already set up. This page can be closed.");
    }
    if (status.telegram.tokenSet) return await claim(token);
    result.replaceChildren();
    step(2);
    // Starts on the model in use, so leaving it alone changes nothing (one not listed here shows as blank).
    current = status.model.provider;
    document.getElementById("provider").value = current;
    showFields();
    create.hidden = false;
    const go = document.getElementById("go");
    go.onclick = async () => {
      go.disabled = true;
      try { await createBot(token); } catch (err) { fail(err); }
      go.disabled = false;
    };
  } catch (err) {
    clearInterval(poll);
    fail(err);
  }
});
</script>
</body>
</html>`;
