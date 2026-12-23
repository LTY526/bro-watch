# How to Contribute

Thank you for your interest in contributing to **bro-watch**! Here are a few ways you can help:

## 🐛 Reporting Bugs

- Before opening a new issue, check existing issues to avoid duplicates.
- Include your **Docker image tag** (or commit SHA), **host OS / Docker version**, and clear steps to reproduce.
- Always scrub private URLs, tokens, API keys, and cookies before attaching logs or screenshots.

## 🚀 Submitting Pull Requests

- **Keep PRs focused:** Target a single feature, bug fix, or refactor per pull request.
- For larger architectural changes, open an issue first to align on the design and document decisions in `docs/decisions/`.
- Run all local checks before opening a PR:
  ```bash
  cd server && bun test && bun run typecheck
  cd ../web && bun test && bunx --bun tsc -p tsconfig.spec.json --noEmit && bunx --bun ng build
  cd .. && sh -n docker-entrypoint.sh && sh -n scripts/container-smoke.sh && xmllint --noout unraid/my-bro-watch.xml
  ```
- Maintain strict security boundaries:
  - Keep normal-user DTOs and SSE channels free of stream URLs, server paths, and admin settings.
  - Render all untrusted external catalog or stream text via Angular text interpolation (`{{ }}`)—never `[innerHTML]`.
  - Keep database mutations and parent request rollups inside `BEGIN IMMEDIATE` transactions, emitting domain events strictly post-commit.

## 📚 Documentation

- Update [docs/user-guide.md](docs/user-guide.md) when user-facing workflows change.
- Update [INSTALL.md](INSTALL.md) when environment variables, container mounts, or deployment behavior change.
- Update [docs/architecture/overview.md](docs/architecture/overview.md) when adding new backend services, routes, or frontend modules.
