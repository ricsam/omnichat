# Contributing

Omnichat is an early-stage, self-hosted browser collaboration project, licensed AGPL-3.0-only. Contributions are welcome under the same license.

1. Use Bun 1.4.2 or later. Run `bun install --frozen-lockfile`.
2. Copy `.env.example` to `.env`, configure your local-only secrets and bootstrap administrator, then follow the README development instructions.
3. Keep changes focused. Discuss major architecture changes before implementing them. Never include `.env`, databases, uploaded files, provider tokens, or private screenshots in a contribution.
4. Run `bun run check`, `bun run test:e2e` (install Playwright Chromium first), and `helm lint charts/omnichat` for packaging changes. Tests must use isolated resources, not your regular development database.
5. Include regression tests, document API/config changes, and describe any untested deployment or browser/media behavior in your pull request.

`shared/types.ts` and `docs/api.md` are the browser/backend contract. Backend security boundaries must be enforced server-side, not merely by hiding controls. Use `openid-client` for protocol validation rather than custom JWT verification in production paths. Prefer reviewable migrations when changing persisted data.

Source formatting uses Prettier. Run `bun run format` or `bun run format:check`. Generated output, caches, test traces and test data stay ignored. Helm Go templates are intentionally excluded from automatic formatting.

## Resource-heavy checks

The optional local media smoke (`bun run test:media`, in `tests/media/`) requires Docker and Chromium fake media devices. It proves only local SFU connections; Internet ICE/TURN acceptance needs separate testing across networks. Do not run untrusted pull-request code on personal infrastructure.

CI is intentionally not automatically enabled in this initial checkout. When it is added, run Linux jobs on GitHub-hosted `ubuntu-24.04` runners, only for relevant source changes (path filters) or on manual dispatch, with concurrency cancellation. While the repository is private, minutes beyond the plan's included GitHub Actions minutes are billed.
