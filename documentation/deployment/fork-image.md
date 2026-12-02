# Fork image (Premiumize, multi-library, chapters)

**Status:** ✅ Published by `.github/workflows/fork-image.yml`

## Where
- Build repo: `github.com/vht24531/readmeabook-fork` (default branch `fork`). The GitHub fork `vht24531/ReadMeABook` keeps upstream's `main` as default, so GitHub does not run workflows that exist only on the fork's branches there.
- Image: `ghcr.io/vht24531/readmeabook`

| Tag | From |
|---|---|
| `latest` | branch `fork` |
| `feat-…` | a `feat/**` branch |
| `sha-<7>` | every build |

amd64 only. Tests (tsc + full vitest) must pass before the image is pushed.

## Update
`git push build fork` (remote `build` = the build repo). Branch `fork` = upstream main + feat/premiumize + feat/multi-library + feat/chapters.

## Run
Same volumes and env as upstream's unified image (`documentation/deployment/unified.md`). Proxmox: run it in Docker, or create an LXC from the OCI image (Proxmox VE 9.1+); see the fork README section.
