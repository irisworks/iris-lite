// The "Deploy kit" page: a customer picks a bot name, taps Create in Telegram, and gets every value the Deploy to
// Cloudflare form asks for. The two Iris secrets are generated in the browser and never sent here; the bot token is
// handed over once by the gateway and shown once.

export const DEPLOY_URL = "https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2Firisworks%2Firis-lite%2Ftree%2Fmain%2Ftemplate";

export function kitHeaders(nonce: string): HeadersInit {
	return {
		"content-type": "text/html; charset=utf-8",
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
		"referrer-policy": "no-referrer",
		"content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
	};
}

export function newNonce(): string {
	return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
}

export function kitPage(nonce: string): string {
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Create your Iris</title>
<style nonce="${nonce}">
body{font:16px/1.5 system-ui,sans-serif;max-width:640px;margin:2rem auto;padding:0 1rem;color:#14213d}
h1{font-size:1.6rem}label{display:block;margin:1rem 0 .25rem;font-weight:600}
input[type=text]{width:100%;padding:.55rem;border:1px solid #9aa5b8;border-radius:6px;font:inherit;box-sizing:border-box}
button,a.btn{display:inline-block;margin-top:1rem;padding:.6rem 1.1rem;border:0;border-radius:6px;background:#2563eb;color:#fff;font:inherit;text-decoration:none;cursor:pointer}
button.small{margin:0 0 0 .5rem;padding:.3rem .7rem;background:#475569}
.err{color:#b91c1c;margin-top:.75rem}.note{background:#fff7e6;border:1px solid #f5c26b;padding:.6rem .8rem;border-radius:6px;margin-top:1rem}
.row{display:flex;align-items:center;margin:.35rem 0}.row code{flex:1;overflow-wrap:anywhere;background:#f1f5f9;padding:.35rem .5rem;border-radius:6px}
.row b{width:11.5rem;flex:none;font-size:.85rem}[hidden]{display:none}
</style></head><body>
<h1>Create your Iris</h1>
<section id="s1"><p>Choose a name for your Telegram bot. No BotFather needed.</p>
<label for="name">Bot name</label><input id="name" type="text" value="Iris Lite" maxlength="48">
<label for="user">Bot username (must end in <code>bot</code>; leave empty to have one picked)</label><input id="user" type="text" placeholder="acme_iris_bot" maxlength="32" autocomplete="off">
<button id="go">Create my bot</button><div id="e1" class="err" role="alert"></div></section>
<section id="s2" hidden><p>Open Telegram and tap <b>Create</b>. <b>Do not change the name or username</b> in Telegram's box.</p>
<a id="tg" class="btn" target="_blank" rel="noopener noreferrer">Open Telegram</a><p id="wait">Waiting for you to tap Create&hellip;</p><div id="e2" class="err" role="alert"></div></section>
<section id="s3" hidden><p><b>Your bot <span id="who"></span> is ready.</b> Copy these five values into the Deploy form.</p>
<div class="note">Save them now. The bot token is shown only once, and the two Iris secrets are generated in your browser and are not stored anywhere else.</div>
<div id="vals"></div>
<a id="dep" class="btn" target="_blank" rel="noopener noreferrer">Deploy to Cloudflare</a>
<p>After it deploys, open <code>https://&lt;your-worker&gt;.&lt;your-subdomain&gt;.workers.dev/setup</code>, paste <b>IRIS_API_TOKEN</b> and click Claim, then open the link and press Start in Telegram.</p></section>
<script nonce="${nonce}">
"use strict";
const $=(id)=>document.getElementById(id);
const b64=(bytes)=>btoa(String.fromCharCode(...bytes));
const rand=(n)=>crypto.getRandomValues(new Uint8Array(n));
$("dep").href=${JSON.stringify(DEPLOY_URL)};
async function start(){
  $("e1").textContent="";$("go").disabled=true;
  try{
    const r=await fetch("/bot-requests",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({name:$("name").value.trim()||"Iris Lite",...($("user").value.trim()?{botUsername:$("user").value.trim()}:{})})});
    const d=await r.json();
    if(!r.ok){$("e1").textContent=d.error||"The gateway refused the request.";$("go").disabled=false;return}
    $("s1").hidden=true;$("s2").hidden=false;$("tg").href=d.createLink;
    poll(d.id,d.pickupSecret,d.botUsername);
  }catch{$("e1").textContent="Could not reach the gateway. Try again.";$("go").disabled=false}
}
async function poll(id,secret,username){
  for(let i=0;i<200;i++){
    await new Promise((ok)=>setTimeout(ok,3000));
    let r,d;
    try{r=await fetch("/bot-requests/"+id,{headers:{authorization:"Bearer "+secret}});d=await r.json()}catch{continue}
    if(r.status===404){$("wait").hidden=true;$("e2").textContent="This request expired or was already used. Reload the page and start again.";return}
    if(d.status==="failed"){$("wait").hidden=true;$("e2").textContent="The gateway could not get your bot's token. Reload and start again.";return}
    if(d.status==="ready"&&d.botToken){show(username,d.botToken);return}
  }
  $("wait").hidden=true;$("e2").textContent="Timed out waiting for Create. Reload and start again.";
}
function show(username,botToken){
  const apiToken=b64(rand(32)).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=+$/,"");
  const encKey=b64(rand(32)).replace(/=+$/,"");
  const values=[["IRIS_API_TOKEN",apiToken],["IRIS_ENCRYPTION_KEY",encKey],["TELEGRAM_BOT_TOKEN",botToken],["IRIS_MODEL_PROVIDER","workers-ai"],["IRIS_MODEL_API_KEY","none"]];
  $("who").textContent="@"+username;$("s2").hidden=true;$("s3").hidden=false;
  for(const [k,v] of values){
    const row=document.createElement("div");row.className="row";
    const label=document.createElement("b");label.textContent=k;
    const code=document.createElement("code");code.textContent=v;
    const btn=document.createElement("button");btn.className="small";btn.textContent="Copy";
    btn.onclick=async()=>{try{await navigator.clipboard.writeText(v);btn.textContent="Copied"}catch{btn.textContent="Select and copy"}};
    row.append(label,code,btn);$("vals").append(row);
  }
}
$("go").onclick=start;
</script></body></html>`;
}
