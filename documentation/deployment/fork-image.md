# Fork image (Premiumize, multi-library, chapters)

**Status:** ✅ Published by `.github/workflows/fork-image.yml`

## Where
- Repo: `github.com/vht24531/ReadMeABook` (a fork of kikootwo/ReadMeABook). `main` = upstream main + the fork's features.
- Image: `ghcr.io/vht24531/readmeabook`

| Tag | From |
|---|---|
| `latest` | `main` |
| `feat-…` | a `feat/**` branch |
| `sha-<7>` | every build |

amd64 only. Tests (tsc + full vitest) must pass before the image is pushed.

## Workflow
- New work: a `feat/*` branch → merge into `main` → push. The image rebuilds.
- Upstream updates: `git fetch upstream && git merge upstream/main` on `main`, run tests, push.
- Contributing a feature back upstream: a PR from its `feat/*` branch to kikootwo/ReadMeABook.
- Upstream's release workflow (`build-unified-image.yml`) only publishes on `v*` tags; the fork never pushes those.

## Run
Same volumes and env as upstream's unified image (`documentation/deployment/unified.md`).
