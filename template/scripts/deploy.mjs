// Deploys the Worker. The browser and run_code bindings need the Workers Paid plan, and Cloudflare refuses a
// deploy that has them on a Free account. When that is the only problem, deploy again without those two
// bindings, so a Free account gets a working Iris instead of a failed build. Any other failure stops here.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const PAID_ONLY_KEYS = ["browser", "worker_loaders"];
const PAID_PLAN_ERROR = /\[code: 10195\]|switch to a paid plan|only available on Workers Paid/i;
const GENERATED_CONFIG = "wrangler.free.generated.json";

// Runs wrangler and keeps a copy of what it said, to look for the paid-plan error. In a terminal wrangler keeps it, so
// login and confirmation prompts work, and the copy is its debug log. Otherwise its output is piped through.
function wrangler(args) {
	const log = process.stdin.isTTY && process.stdout.isTTY ? join(mkdtempSync(join(tmpdir(), "iris-deploy-")), "wrangler.log") : null;
	return new Promise((resolve) => {
		let output = "";
		const done = (ok, extra = "") => {
			if (log) {
				try { output = readFileSync(log, "utf8"); } catch {}
				rmSync(dirname(log), { recursive: true, force: true });
			}
			resolve({ ok, output: output + extra });
		};
		// shortcut: on Windows the shell splits arguments that contain spaces; quote them here if anyone passes one.
		const child = spawn("wrangler", args, {
			shell: process.platform === "win32",
			stdio: log ? "inherit" : ["inherit", "pipe", "pipe"],
			env: log ? { ...process.env, WRANGLER_LOG_PATH: log } : process.env,
		});
		child.stdout?.on("data", (chunk) => { output += chunk; process.stdout.write(chunk); });
		child.stderr?.on("data", (chunk) => { output += chunk; process.stderr.write(chunk); });
		child.on("error", (error) => done(false, String(error)));
		child.on("close", (code) => done(code === 0));
	});
}

/** Removes // and block comments and trailing commas outside strings, so wrangler.jsonc can be read as JSON. */
function stripJsonc(text) {
	let out = "";
	let inString = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		const next = text[i + 1];
		if (inString) {
			out += c;
			if (c === "\\") out += text[++i];
			else if (c === '"') inString = false;
		} else if (c === '"') {
			inString = true;
			out += c;
		} else if (c === "/" && next === "/") {
			while (i < text.length && text[i] !== "\n") i++;
			out += "\n";
		} else if (c === "/" && next === "*") {
			i += 2;
			while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
			i++;
		} else if (c === "}" || c === "]") {
			out = out.replace(/,(\s*)$/, "$1") + c; // a string would end in a quote, so this comma is never inside one
		} else out += c;
	}
	return out;
}

// The last thing in the build log, which is all the Deploy button shows when it finishes.
function nextStep(output) {
	const url = /https:\/\/[\w.-]+\.workers\.dev/.exec(output)?.[0] ?? "<your Worker's workers.dev address>";
	console.log(`\n👉 ONE MORE STEP: open ${url}/setup\n   and enter the password you chose.\n`);
}

const args = process.argv.slice(2);
const first = await wrangler(["deploy", ...args]);
if (first.ok) {
	nextStep(first.output);
	process.exit(0);
}
if (!PAID_PLAN_ERROR.test(first.output)) process.exit(1);

console.log("\nThis Cloudflare account is on the Free plan, and the browser and run-code tools need the Workers Paid plan.");
console.log("Deploying again without them. Everything else works; upgrade to Workers Paid and redeploy to get them.\n");

// Takes the caller's -c / --config out of the arguments, so the retry reads that file and passes its own copy instead.
let source = "wrangler.jsonc";
const rest = [];
for (let i = 0; i < args.length; i++) {
	const match = /^(?:-c|--config)(?:=(.*))?$/.exec(args[i]);
	if (match) source = match[1] ?? args[++i];
	else rest.push(args[i]);
}

const config = JSON.parse(stripJsonc(readFileSync(source, "utf8")));
for (const section of [config, ...Object.values(config.env ?? {})]) {
	for (const key of PAID_ONLY_KEYS) delete section[key];
}
// Next to the source, because wrangler resolves `main` relative to the config file.
const generated = join(dirname(source), GENERATED_CONFIG);
writeFileSync(generated, JSON.stringify(config, null, "\t"));
try {
	const retry = await wrangler(["deploy", "-c", generated, ...rest]);
	if (retry.ok) nextStep(retry.output);
	process.exitCode = retry.ok ? 0 : 1;
} finally {
	rmSync(generated, { force: true });
}
