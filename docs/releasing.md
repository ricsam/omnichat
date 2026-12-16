# Packaging Omnichat for self-hosting

This is a manual release process. It never requires access to your Kubernetes cluster. A build does not publish a container, change GitHub access or run Helm against a live namespace.

## Verify and package

Use a clean source tree at the revision to release. Check that the version in `package.json` matches both `version` and `appVersion` in `charts/omnichat/Chart.yaml` for an application release. Keep private operational notes, cluster values, credentials, data and traces out of the source tree and archives. Review the file list and run secret checks before any publication.

```sh
bun install --frozen-lockfile
bun run check
bunx playwright install chromium
bun run test:e2e
bun run format:check
bash tests/helm/check.sh
# Optional local media verification with Docker and Chromium:
bun run test:media

mkdir -p release
helm package charts/omnichat --destination release
helm show readme release/omnichat-0.6.0.tgz
helm template review release/omnichat-0.6.0.tgz --set secrets.bootstrap.existingSecret=omnichat-bootstrap >/dev/null
```

For a working tree with **all** public source committed, `git archive --prefix=omnichat-0.6.0/ --format=tar.gz -o release/omnichat-0.6.0-source.tar.gz HEAD` builds an archive without history. Include the AGPL license, dependency lock, font and icon notices, build instructions and source corresponding to the exact image. Do not use a raw tar of a developer checkout.

## Image and chart distribution

Publish the container to GHCR before releasing the chart. The canonical image is `ghcr.io/ricsam/omnichat-server`. Build for Linux AMD64 or provide a multi-architecture manifest. Update the image version, digest documentation and chart values to match the release. Verify anonymous pulls; public source alone does not grant package access.

The Helm repository is a static GitHub Pages site built from the root of `gh-pages`. The chart archive in the GitHub release must be byte-for-byte identical to the one indexed by Pages. Keep previously published charts and index entries. Use a separate directory for site publishing; do not switch the application checkout to `gh-pages`.

```sh
# In a separate, up-to-date clone of the gh-pages branch, copy the new
# versioned archive into the root, update the landing page and then run:
helm repo index . --url https://ricsam.github.io/omnichat/ --merge index.yaml
# Review the diff, then commit the index, archive and landing page together.
```

Publish the matching source, image archive, Helm archive and SHA256SUMS with the GitHub release. After Pages finishes building, use a fresh Helm configuration and cache to verify `helm repo add`, `helm pull`, the package digest and a render with the documented first-install values. Run a fresh install and upgrade in a disposable namespace before production use.

See the [chart README](../charts/omnichat/README.md) for credentials, HTTPS, persistence, installation and bootstrap removal.
