# Pickforge release checklist

Owner-only release procedure. Set `VERSION` once and run the steps in order. Stop on the
first failure, never move or reuse a tag, and keep the GitHub release as a draft until
every gate passes.

```sh
export VERSION=0.4.0      # the version being released
export TAG="v${VERSION}"
export REPO=pickforge/brontes
cd ~/Projects/Pickforge/pickforge
```

Prereleases (`X.Y.Z-*`) publish to npm `next` and create a GitHub prerelease draft. Stable
versions publish to `latest` and create a standard draft. Every other step is identical.

## 1. Prepare a clean release checkout

```sh
git fetch origin --prune
git switch main
git pull --ff-only
test -z "$(git status --porcelain)"
test "$(node scripts/check-release-versions.mjs "$TAG")" = "$VERSION"
```

`scripts/check-release-versions.mjs` is the single check for version consistency across all
workspace packages, root manifest, Cargo workspace, and tag; the release workflow runs the
same script.

Verify the tag does not exist locally or on `origin`:

```sh
! git rev-parse "$TAG" >/dev/null 2>&1
! git ls-remote --exit-code --tags origin "refs/tags/$TAG" >/dev/null 2>&1
```

## 2. Run the local gates

```sh
bun install --frozen-lockfile
bun run typecheck
bun run lint
bun run test
bun run build
cargo fmt --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo build --release --locked
test "$(./target/release/pickforge --version)" = "pickforge $VERSION"
```

## 3. Run the opt-in live Flutter test

Requires a real Flutter SDK and disposable project (never replaced by a mock). Because the
test runs `flutter create --offline`, the pub cache must already hold template packages
such as `flutter_lints` and `cupertino_icons`. On a fresh machine or after upgrading
Flutter, run one online `flutter create` in a scratch directory first.

```sh
PICKFORGE_LIVE_FLUTTER=1 cargo test -p pickforge-brontes --test live_flutter
```

Stop if the live target is missing, skipped, or fails.

## 4. Run the device pass

Run the workspace `device-pass` skill on the real Flutter flow from the README:

1. Run `pickforge doctor`, then `pickforge init`.
2. Start the app with `pickforge-lab desktop exec` inside a desktop session.
3. Inspect, click, edit only the intended Dart source, hot reload, and repeat the
   scenario.
4. Capture before and after screenshots and run `pickforge evidence record`.
5. Get an independent vision verdict from the skill.

Record device, OS, Flutter version, evidence report path, and screenshot paths in the
release log. Proceed only on an explicit `PASS` verdict; `INCONCLUSIVE`, a missing
screenshot, a skipped review, or a dirty project tree fails the release.

## 5. Optional: run the candidate smoke locally

The release workflow runs this automatically (steps 7 and 8); run locally only when
debugging the gate itself. It installs candidate artifacts into an isolated home without
touching your real home or the generated project tree.

```sh
bun run build
npx --yes @sentry/cli@3.8.0 sourcemaps inject packages/cli/dist
cargo build --release --locked
rm -rf /tmp/candidate && mkdir -p /tmp/candidate/npm /tmp/candidate/assets
(cd packages/cli && npm pack --pack-destination /tmp/candidate/npm)
cargo build --release --locked -p pickforge-brontes-viewer
cp target/release/pickforge-viewer /tmp/candidate/assets/pickforge-viewer-linux-x86_64
strip /tmp/candidate/assets/pickforge-viewer-linux-x86_64
(cd /tmp/candidate/assets && sha256sum pickforge-viewer-linux-x86_64 > pickforge-viewer-linux-x86_64.sha256)
cp target/release/pickforge /tmp/candidate/assets/pickforge-linux-x86_64
strip /tmp/candidate/assets/pickforge-linux-x86_64
(cd /tmp/candidate/assets && sha256sum pickforge-linux-x86_64 > pickforge-linux-x86_64.sha256)
(cd /tmp/candidate/npm && sha256sum "pickforge-brontes-${VERSION}.tgz" > "pickforge-brontes-${VERSION}.tgz.sha256")
rm -rf /tmp/smoke-evidence && mkdir -m 777 /tmp/smoke-evidence
docker run --rm --platform linux/amd64 \
  -v "$PWD/scripts:/opt/pickforge/scripts:ro" \
  -v /tmp/candidate:/opt/pickforge/candidate:ro \
  -v /tmp/smoke-evidence:/opt/pickforge/evidence \
  -e "PICKFORGE_SMOKE_VERSION=$VERSION" \
  -e PICKFORGE_SMOKE_ASSET_DIR=/opt/pickforge/candidate/assets \
  -e "PICKFORGE_SMOKE_TARBALL=/opt/pickforge/candidate/npm/pickforge-brontes-${VERSION}.tgz" \
  -e PICKFORGE_SMOKE_EVIDENCE=/opt/pickforge/evidence \
  -e NODE_VERSION=24.20.0 \
  -e NODE_SHA256=2f2c0da162318f0de47665410c7c8c2ed3d36c8f3105de4bbc61176c70a7cbf2 \
  ghcr.io/cirruslabs/flutter@sha256:46691e311715845de03a3ba4753a475476936805b29431b1f00f1816981033f8 \
  bash -lc '
    set -eu
    curl -fsSL -o /tmp/node.tar.xz \
      "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz"
    echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c -
    mkdir -p /opt/node
    tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1
    export PATH="/opt/node/bin:$PATH"
    node --version
    exec /opt/pickforge/scripts/candidate-smoke.sh
  '
cat /tmp/smoke-evidence/summary.md
```

Keep the image digest in sync with `.github/workflows/candidate-artifacts.yml` in a single
commit and rerun this smoke after any change. The image already includes `curl`, `tar`,
`xz`, and CA certificates.

CI skips the Node download by bind-mounting the Ubuntu 24.04 runner's Node read-only at
`/opt/node`. Update the pinned Node version and checksum from
`https://nodejs.org/dist/v<version>/SHASUMS256.txt` when refreshing.

On Apple silicon macOS, run the smoke against the downloaded asset:

```sh
PICKFORGE_SMOKE_VERSION="$VERSION" \
PICKFORGE_SMOKE_ASSET_DIR=/absolute/path/release-assets \
PICKFORGE_SMOKE_ASSET=pickforge-macos-arm64 \
PICKFORGE_SMOKE_EXPECT_ARCH=arm64 \
  bash scripts/candidate-smoke.sh
```

## 6. Write the release notes

`docs/releases/UNRELEASED.md` becomes the GitHub release body via
`gh release create --notes-file`. Remove all drafting notes, placeholders, and unrun
validation claims:

```sh
$EDITOR docs/releases/UNRELEASED.md
grep -n -i -E 'to be updated|not executed|TODO|section is (still )?a draft|^[[:space:]#>*_-]*draft([[:space:]]+(release[[:space:]]+)?(notes|instructions|placeholder|copy)|[[:space:]]*[-:][[:space:]]|[[:space:]]*$)|drafting[[:space:]]+(notes|instructions|placeholder|copy)' docs/releases/UNRELEASED.md   # must print nothing
git commit -am "docs(release): notes for $VERSION"
git push origin main
```

## 7. Optional: dry-run the release workflow

A manual dispatch with an empty or non-matching `confirm` input builds artifacts, runs all
smokes and gates, and publishes nothing. Only the publish job holds `contents: write` and
`id-token: write`, and it runs only when `confirm` exactly matches `$TAG` on `main`.

Filter the workflow run by commit SHA and event rather than `--limit 1`, which could match
an unrelated `release.yml` run such as the tag run in step 8:

```sh
HEAD_SHA="$(git rev-parse HEAD)"
gh workflow run release.yml --repo "$REPO" --ref main -f confirm=
sleep 10
RUN_ID="$(gh run list --repo "$REPO" --workflow release.yml \
  --event workflow_dispatch --branch main --limit 20 \
  --json databaseId,headSha --jq \
  "[.[] | select(.headSha == \"$HEAD_SHA\")] | .[0].databaseId")"
test -n "$RUN_ID"
gh run watch "$RUN_ID" --repo "$REPO" --exit-status
```

Download and inspect both smoke summaries:

```sh
rm -rf /tmp/candidate-evidence
gh run download "$RUN_ID" --repo "$REPO" \
  -n candidate-smoke-linux -n candidate-smoke-macos -D /tmp/candidate-evidence
cat /tmp/candidate-evidence/candidate-smoke-linux/summary.md
cat /tmp/candidate-evidence/candidate-smoke-macos/summary.md
```

## 8. Create the tag and wait for the release workflow

Only the owner creates and pushes the tag. The workflow publishes through npm OIDC only
after the Linux container smoke, Apple silicon smoke, and lab and Rust gates all pass:

```sh
test -z "$(git status --porcelain)"
test "$(git branch --show-current)" = main
git pull --ff-only
git tag -a "$TAG" -m "Pickforge $VERSION"
git push origin "$TAG"
```

Match the workflow run by both tag and commit SHA so a recent step 7 dry run is never
mistaken for the tag run:

```sh
TAG_SHA="$(git rev-parse "$TAG^{commit}")"
RUN_ID=""
for _ in $(seq 1 30); do
  RUN_ID="$(gh run list --repo "$REPO" --workflow release.yml \
    --event push --branch "$TAG" --limit 20 \
    --json databaseId,headSha --jq \
    "[.[] | select(.headSha == \"$TAG_SHA\")] | .[0].databaseId")"
  [ -n "$RUN_ID" ] && break
  sleep 10
done
test -n "$RUN_ID"
gh run view "$RUN_ID" --repo "$REPO" --json event,headBranch,headSha --jq \
  '"\(.event) \(.headBranch) \(.headSha)"'
gh run watch "$RUN_ID" --repo "$REPO" --exit-status
```

Confirm the printed line matches `push`, `$TAG`, and `$TAG_SHA` before continuing.

## 9. Inspect the draft and its assets

```sh
RELEASE_JSON="$(gh release view "$TAG" --repo "$REPO" --json isDraft,isPrerelease,assets,url)"
printf '%s\n' "$RELEASE_JSON" | jq .
test "$(printf '%s' "$RELEASE_JSON" | jq -r .isDraft)" = true
ASSET_DIR="$(mktemp -d)"
gh release download "$TAG" --repo "$REPO" --dir "$ASSET_DIR"
(
  cd "$ASSET_DIR"
  sha256sum -c pickforge-linux-x86_64.sha256
  sha256sum -c pickforge-viewer-linux-x86_64.sha256
  sha256sum -c pickforge-macos-arm64.sha256
)
chmod +x "$ASSET_DIR/pickforge-linux-x86_64"
test "$($ASSET_DIR/pickforge-linux-x86_64 --version)" = "pickforge $VERSION"
chmod +x "$ASSET_DIR/pickforge-viewer-linux-x86_64"
test "$($ASSET_DIR/pickforge-viewer-linux-x86_64 --version)" = "pickforge-viewer $VERSION"
# `pickforge-lab update` installs this release only with this signature.
UPDATE_KEY="$(sed -n 's/^export const UPDATE_PUBLIC_KEY = "\(.*\)";$/\1/p' packages/cli/src/update/release.ts)"
minisign -V -H -P "$UPDATE_KEY" -m "$ASSET_DIR/update.json"
test "$(jq -r .version "$ASSET_DIR/update.json")" = "$VERSION"
for name in pickforge-linux-x86_64 pickforge-viewer-linux-x86_64 pickforge-macos-arm64; do
  test "$(jq -r --arg name "$name" '.assets[$name].sha256' "$ASSET_DIR/update.json")" \
    = "$(cut -d' ' -f1 "$ASSET_DIR/$name.sha256")"
done
```

Expected assets:

- `pickforge-linux-x86_64`
- `pickforge-linux-x86_64.sha256`
- `pickforge-viewer-linux-x86_64`
- `pickforge-viewer-linux-x86_64.sha256`
- `pickforge-macos-arm64`
- `pickforge-macos-arm64.sha256`
- `update.json`
- `update.json.minisig`

Verify the draft checksums match the smoked artifacts from the same `$RUN_ID`:

```sh
rm -rf /tmp/tag-evidence
gh run download "$RUN_ID" --repo "$REPO" \
  -n candidate-smoke-linux -n candidate-smoke-macos -D /tmp/tag-evidence
grep -h 'sha256' /tmp/tag-evidence/candidate-smoke-linux/facts.txt \
  /tmp/tag-evidence/candidate-smoke-macos/facts.txt
(cd "$ASSET_DIR" && sha256sum pickforge-linux-x86_64 pickforge-macos-arm64)
```

Every `asset sha256` line must match its draft asset, and the Linux `npm tarball sha256`
must match the checksum verified by the publish job.

## 10. Publish and verify the public paths

Run only after every earlier step succeeds:

```sh
gh release edit "$TAG" --repo "$REPO" --draft=false
PUBLIC_ASSET_DIR="$(mktemp -d)"
for file in pickforge-linux-x86_64 pickforge-linux-x86_64.sha256; do
  curl -fsSL "https://github.com/$REPO/releases/download/$TAG/$file" \
    -o "$PUBLIC_ASSET_DIR/$file"
done
(cd "$PUBLIC_ASSET_DIR" && sha256sum -c pickforge-linux-x86_64.sha256)
npm view "@pickforge/brontes@$VERSION" version
npm view @pickforge/brontes dist-tags --json
curl -fsSL https://pickforge.dev/install.sh | head -n 5
```

Confirm all final checks:

- The GitHub release is public and marked prerelease if and only if `$VERSION` is a
  prerelease.
- `npm view @pickforge/brontes@$VERSION version` equals `$VERSION`, and `latest` moved
  only for a stable release.
- Both Rust targets and checksum files are public.
- `brontes-bundle-linux-x86_64.tar.gz` and its checksum file are public, and signed
  `update.json` lists the bundle.
- `https://pickforge.dev/install.sh` serves the canonical installer.

If Sentry sourcemaps were uploaded, send one opted-in fatal event from the published
package and verify stack frames in the Sentry `picklab` project resolve to `src/`
TypeScript files under `@pickforge/brontes@$VERSION` (not `dist/` chunks):

```sh
PICKFORGE_TELEMETRY=1 npx --yes -p "@pickforge/brontes@$VERSION" \
  pickforge-lab internal takeover-watchdog --session pf-symbolication-check \
  --lease pf-symbolication-check --interval invalid
```

It exits `1` with `error: Invalid --interval "invalid"`.

## 11. Reset the notes for the next release

The published GitHub release text is now authoritative for `$VERSION`:

```sh
cp docs/releases/TEMPLATE.md docs/releases/UNRELEASED.md
git commit -am "docs(release): reset unreleased notes after $VERSION"
git push origin main
```

If anything fails after the npm publish or tag push, keep the GitHub release as a draft
and fix forward with a new version and tag. Never move or overwrite a published tag; once
a release is public, rerunning the publish job fails rather than replacing assets.

## One-time setup (completed; kept for recovery)

- Initial `pickforge` publish ran manually from a verified tree because npm trusted
  publishing cannot create a new package.
- npm trusted publishing is configured on `pickforge` for org `pickforge`, repo
  `pickforge`, workflow `release.yml`, and no environment. Check these settings if OIDC
  publishing fails.
- macOS signing and notarization policy lives in [SIGNING.md](SIGNING.md) and is enforced
  by the macOS candidate smoke.
