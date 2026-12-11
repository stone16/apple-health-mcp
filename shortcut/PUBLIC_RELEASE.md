# Public Shortcut assets

Build and sign all three variants from the exact integrated commit intended
for the release. Use a Mac with Python 3.10+, the built-in signing and archive
tools, and an existing Shortcuts signing session. Apple receives the generic
workflow during signing. The CLI defaults to the contact-sharing mode, which
includes contact information. Use `--mode anyone` on each invocation.
[Apple's CLI signing guide](https://support.apple.com/guide/shortcuts-mac/run-shortcuts-from-the-command-line-apd455c82f02/mac)

## Create and audit a candidate

Run from the intended checkout. Use a fresh output path outside the repo, with
its parent directory already present and private. For large artifacts use the
team's NAS asset location.

```sh
umask 077
commit="$(git rev-parse HEAD)"
release_dir="/absolute/private/asset-folder/apple-health-shortcuts-$commit"
mkdir -m 700 "$release_dir"
python3 -I shortcut/public_package.py "$commit" "$release_dir/unsigned" --prepare
for stem in Apple-Health-Sync Apple-Health-Sync-Sleep Apple-Health-Sync-Watch; do
  /usr/bin/shortcuts sign --mode anyone \
    -i "$release_dir/unsigned/$stem-unsigned.shortcut" \
    -o "$release_dir/$stem.shortcut" || break
done
python3 -I shortcut/public_package.py "$commit" "$release_dir" --manifest
python3 -I shortcut/public_package.py "$commit" "$release_dir"
(cd "$release_dir" && shasum -a 256 -c SHA256SUMS.txt)
```

The script reads the builder from that Git commit and generates and lints the
Base, Sleep and Watch XML plists. If signing a variant fails, inspect the CLI
error privately and retry that variant before creating the manifest.
The audit verifies the AEA1 auth block and payload signature, pins the Apple Root CA
G3 and Apple System Integration CA 4 certificates, and verifies the chain.
The leaf must have the observed Apple-only subject and extension shape, and
all three leaves must have different CNs, serials, and public keys. The
comparison only establishes the absence of a repeated visible leaf identity
within this set. Apple can observe the signing transaction. An auth key,
certificate or signer metadata change stops the audit for private review.
[Apple PKI trust anchors](https://www.apple.com/certificateauthority/)

The script checks the archive members and compares the signed workflow with
the exact generated plist, allowing only observed signing metadata. It checks
both import questions and initial Text placeholders, the absence of literal
credentials and personal endpoints in the generic workflow, and all eight
ordered Watch segments. The installer fills in their own URL and token on
their device. Review generator changes and its structure tests before release,
then treat only a set with matching `SHA256SUMS.txt` and `provenance.json`
as a candidate. This audit covers the files, with device import and HealthKit
behavior covered separately by [native acceptance](NATIVE_E2E.md).

## Release handoff

Once the repository's publication review passes, associate the three files,
`SHA256SUMS.txt`, and `provenance.json` with the GitHub Release tag for the same
commit. Use that release's newly audited set. Keep the signed containers out
of Git history. Release download URL formats, once public:

- Stable: `https://github.com/stone16/apple-health-mcp/releases/latest/download/<filename>`
- Pinned: `https://github.com/stone16/apple-health-mcp/releases/download/<tag>/<filename>`

After publication, download as an anonymous reader into a fresh directory.
Replace `vX.Y.Z` with the actual tag.

```sh
tag='vX.Y.Z'
download_dir="$(mktemp -d)"
repo_url='https://github.com/stone16/apple-health-mcp/releases'
for file in Apple-Health-Sync.shortcut Apple-Health-Sync-Sleep.shortcut Apple-Health-Sync-Watch.shortcut SHA256SUMS.txt provenance.json; do
  curl -q --noproxy '*' -fLsS "$repo_url/download/$tag/$file" -o "$download_dir/$file" || break
done
(cd "$download_dir" && shasum -a 256 -c SHA256SUMS.txt)
```

Compare the downloaded provenance's source commit with the release tag and
audited provenance. If making this the latest release, repeat the anonymous
download against `latest/download` and compare its checksums with the pinned
set. [GitHub's release asset link formats](https://docs.github.com/en/repositories/releasing-projects-on-github/linking-to-releases)
