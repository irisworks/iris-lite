# Contributing to Iris Lite

## Reporting bugs and ideas

Open an issue with what you did, what you expected and what happened, plus the
model provider and any relevant Worker logs (remove secrets first). For security
problems, do not open an issue: see [SECURITY.md](SECURITY.md).

## Development

You need Node 22.19 or newer.

```bash
npm ci
npm run typecheck
npm test
npx wrangler deploy --dry-run   # the Worker builds; no account needed
```

Integration tests with real Durable Objects:

```bash
cd test/workerd && npm ci && npm test
```

## Pull requests

1. Fork, and create a branch from `main`.
2. Keep the change small and focused, with tests for new behaviour.
3. If behaviour changes, add a `CHANGELOG.md` entry under `[Unreleased]` and
   update `docs/` or the README in the same PR. The Docs Guard check enforces
   this; maintainers can apply `changelog-not-needed` or `docs-not-needed`.
4. Never commit secrets. CI scans the full history with gitleaks.
5. Describe what changed, why, and how you tested it.

A maintainer's approval and green CI are needed to merge.

## Releases

Maintainers only: see [RELEASING.md](RELEASING.md).

## License

Contributions are licensed under the [Apache License 2.0](LICENSE).
