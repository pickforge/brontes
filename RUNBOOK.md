# Pickforge rename and alpha runbook

This runbook records the original PickLab rename and alpha release. Do not repeat the
rename commands on the current repositories. For Brontes, use the
[release checklist](docs/releases/CHECKLIST.md).

## 1. Rename the GitHub repositories

Rename the former IDE repository first so `pickforge` is free:

```sh
gh repo rename --repo pickforge/pickforge pickforge-ide --yes
gh repo rename --repo pickforge/picklab pickforge --yes

gh repo view pickforge/pickforge-ide --json nameWithOwner,url
gh repo view pickforge/pickforge --json nameWithOwner,url
```

## 2. Update local remotes

```sh
git -C ~/Projects/Pickforge/pickforge remote set-url origin git@github.com:pickforge/pickforge-ide.git
git -C ~/Projects/Pickforge/picklab remote set-url origin git@github.com:pickforge/pickforge.git

git -C ~/Projects/Pickforge/pickforge remote -v
git -C ~/Projects/Pickforge/picklab remote -v
```

## 3. Merge the rename wave

Merge the rename PR into `main` only after `pickforge/picklab` has been renamed to
`pickforge/pickforge`.

## 4. Merge the alpha gate

Retarget the alpha-gate PR to `main`, wait for every check to pass, and merge after final
human review.

## 5. Cut and verify the alpha

Follow [docs/releases/CHECKLIST.md](docs/releases/CHECKLIST.md) from start to finish. It
defines the version-parametric sequence for local gates, the opt-in live Flutter test, the
real-device vision pass, release notes, the optional dry run, tag creation, workflow
monitoring, draft asset checks, and publication.

Keep the GitHub release as a draft until every gate passes. Only the owner creates and
pushes the tag.

A manual workflow dispatch is a dry run (building candidate artifacts and running both
candidate smokes) unless `confirm` exactly matches the release tag (`v<version>`) on
`main`. Only the publish job holds write and OIDC permissions, so a dry run cannot publish.
Use `confirm` only for owner recovery, never as part of a normal tagged release.

## 6. Deprecate the old package later

Run this only after verifying the new package and installer:

```sh
npm deprecate @pickforge/picklab@'*' 'Renamed to pickforge'
```

## 7. Verification checklist

```sh
gh repo view pickforge/pickforge --json nameWithOwner,url
git -C ~/Projects/Pickforge/picklab ls-remote origin HEAD
npm view pickforge@next version
npm view pickforge@next dist-tags --json
npm view pickforge@next bin --json
npm exec --yes --package=pickforge@next -- pickforge-lab --version
curl -fsSL https://pickforge.dev/install.sh | grep -F 'package_spec="pickforge@next"'
curl -fsSL https://pickforge.dev/picklab/install.sh | grep -F 'package_spec="pickforge@next"'
gh release view v0.4.0-alpha.1 --repo pickforge/pickforge --json isDraft,isPrerelease,assets,url
npm view @pickforge/picklab deprecated
```

Confirm each item:

- `pickforge/pickforge-ide` is the former IDE repository.
- `pickforge/pickforge` is this repository.
- `pickforge@next` resolves to `0.4.0-alpha.1`.
- The package exposes `pickforge-lab` and `pickforge-mcp`.
- The release workflow names `pickforge` as its trusted-publisher package.
- The GitHub prerelease includes both Rust target binaries and both `.sha256` files.
- `https://pickforge.dev/picklab/install.sh` still installs `pickforge@next` during the
  alpha.
- `pickforge-lab doctor` prints the active state directory.
- Linking Claude Code, Codex, or Pi writes `pickforge-lab` and replaces owned legacy
  `picklab` entries.
- Existing state stays under `~/.pickforge/picklab/` and `~/.picklab/`; new TypeScript
  state writes under `~/.pickforge/lab/`.
- The old npm package is deprecated only after the new package is verified.
