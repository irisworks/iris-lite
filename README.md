# Iris Lite

[Iris](https://github.com/irisworks/iris-core) as a serverless Cloudflare Worker with Durable Objects: no server to manage, bring your own model key, one deploy per Iris. Telegram and a sessions API.

## Install

From a terminal:

```bash
git clone https://github.com/irisworks/iris-lite.git
cd iris-lite && npm ci
node scripts/install.mjs
```

The full walkthrough, features and costs are in [docs/iris-lite.md](docs/iris-lite.md).

## Development

```bash
npm ci
npm run typecheck
npm test
(cd test/workerd && npm ci && npm test)   # real Durable Objects under workerd
```

## License

[Apache 2.0](LICENSE). Security reports: see [SECURITY.md](SECURITY.md).
