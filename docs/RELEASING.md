# Scratchtree prereleases

Publish the Apple Silicon DMG and the Arch Linux x86_64 Preview package as separate assets on every GitHub prerelease. Build both from the same reviewed release commit, and verify both before publication. Version 0.3.2 introduced the direct-download Mac update channel. Keep manual installer downloads available for both platforms. State the behavior of the exact installer being released. The direct-download Apple Silicon sync build includes registration and subscription management. The retained alpha.5 installer uses local notes only. [README.md](../README.md#download-and-install) is the installation guide for the current public downloads.

The Mac download for [v0.2.8](https://github.com/Barbacoa08/scratchtree/releases/tag/v0.2.8) is the first public Developer ID-signed and notarized DMG. Earlier public Mac DMGs contain ad-hoc signed apps. Follow the Developer ID path for current direct distribution.

The Mac release identifier is `tech.barbajoe.scratchtree`. App data is stored separately from the bundle. Use a deliberate private backup and transfer plan before testing on actual notes. The procedure below covers direct distribution through GitHub and the website. Future Mac App Store distribution has its own requirements and is tracked in [DISCUSSIONS.md](../DISCUSSIONS.md#mac-app-store-distribution).

## Scope and prerequisites

- Follow [CONTRIBUTING.md](../CONTRIBUTING.md), including independent reviews, verification, and source identity. Packaging is not a replacement for implementation acceptance.
- Confirm current authorization for the private work being performed, including use of signing credentials and submission to Apple. A private candidate can be prepared and tested ahead of a publication decision. Verify publication authorization at the [publication step](#release-notes-upload-and-publication).
- Use the README's pinned Node, pnpm, and Rust versions, macOS command-line build prerequisites, the `aarch64-apple-darwin` Rust target, Python 3 with `venv`, and authenticated GitHub CLI access to `Barbacoa08/scratchtree`. Select the toolchains in the shell before running Tauri's child commands. Do not depend on another worktree's ignored toolchain/cache paths.
- Start from a clean, freshly fetched, verified release commit, normally merged `origin/main`, in an isolated worktree. Record commit/tree IDs, tool versions, architecture, commands, outcomes, and omissions in a dated ignored `.projects/` task folder.
- Never use an original third-party application profile or bundle personal notes, IndexedDB/SQLite profiles, backups, exports, private captures, credentials, or scratch directories. New installations start empty. Do not launch against an existing user profile merely to package the installer.
- For Developer ID signing, use the authorized signing Mac with a valid **Developer ID Application** identity and its matching private key in Keychain. Select the exact identity from `security find-identity -v -p codesigning`. If the trust chain is missing its intermediate, use [Apple's Developer ID intermediate guidance](https://developer.apple.com/support/developer-id-intermediate-certificate/). Keep trust settings intact.
- Keep notarization credentials in a local Keychain profile. Use `xcrun notarytool store-credentials` interactively when setting up the profile. Keep passwords, private keys, certificate requests, account identifiers, local Keychain profile names, and raw receipts out of Git, public CI output, and release assets. The documented profile and identity variables below are local inputs. [Apple's notarization workflow](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)

For a prose-only PR, documentation checks are sufficient and no new installer is needed. For a runtime release, verify the selected source under the contributor guide, and record the applicable packaged native checks and their limits. If a squash merge leaves the complete tracked tree identical to the tested PR head, retain both identities and the verified tree equality; do not imply a fresh test run occurred. Build the release afresh from the selected clean commit.

## Build and stage an immutable application

The shell examples assume the repository root and one continuing shell. Keep error checking enabled so a failed build cannot fall through to packaging a cached artifact. Set `release_tag` in your shell to the approved, unused tag before running the commands. Check the release list and existing tags. Keep the package manifest, Tauri configuration, Cargo manifest, and Scratchtree’s Cargo lockfile entry on the same internal version in the reviewed source. The Arch build takes its package version from the Tauri-built Debian artifact. The website’s installer links and Mac update offer advance only after the public downloads are verified.

```sh
set -eu
umask 022
gh release list --repo Barbacoa08/scratchtree
: "${release_tag:?Set the approved, unused release tag}"
release_signing=developer-id # Use ad-hoc only for an explicitly authorized ad-hoc build.
# Keep GitHub's prerelease flag while the application remains in alpha.

git fetch origin --prune
test -z "$(git status --porcelain)"
release_commit=$(git rev-parse HEAD)
test "$release_commit" = "$(git rev-parse origin/main)"
release_dir=$(mktemp -d "$PWD/.projects/$(date +%F)-mac-release-XXXXXX")
git rev-parse HEAD 'HEAD^{tree}' > "$release_dir/source-identity.txt"
node --version > "$release_dir/tool-versions.txt"
pnpm --version >> "$release_dir/tool-versions.txt"
rustc --version >> "$release_dir/tool-versions.txt"
cargo --version >> "$release_dir/tool-versions.txt"
python3 --version >> "$release_dir/tool-versions.txt"
/usr/bin/swift --version >> "$release_dir/tool-versions.txt"
sw_vers >> "$release_dir/tool-versions.txt"

pnpm install --frozen-lockfile
release_target_dir=$(python3 -c 'import os; from pathlib import Path; print(Path(os.environ.get("CARGO_TARGET_DIR", "src-tauri/target")).resolve())')
env -u TAURI_CONFIG -u APPLE_SIGNING_IDENTITY -u APPLE_CERTIFICATE \
  -u APPLE_CERTIFICATE_PASSWORD -u APPLE_ID -u APPLE_PASSWORD -u APPLE_TEAM_ID \
  CARGO_TARGET_DIR="$release_target_dir" \
  pnpm exec tauri build --ci --no-sign --bundles app --target aarch64-apple-darwin \
  --config "$(node scripts/diagnostics-native.mjs --sync)" \
  > "$release_dir/build-app.log" 2>&1

test -z "$(git status --porcelain)"
mkdir "$release_dir/staging" "$release_dir/assets"
release_app="$release_dir/staging/Scratchtree.app"
ditto "$release_target_dir/aarch64-apple-darwin/release/bundle/macos/Scratchtree.app" "$release_app"
case "$release_signing" in
  developer-id)
    : "${release_identity:?Set the fingerprint of the verified local Developer ID Application identity}"
    codesign --force --sign "$release_identity" --options runtime --timestamp "$release_app"
    ;;
  ad-hoc)
    codesign --force --sign - --timestamp=none \
      --identifier tech.barbajoe.scratchtree "$release_app"
    ;;
  *) exit 1 ;;
esac
codesign --verify --deep --strict --verbose=2 "$release_app"
codesign --display --verbose=4 --requirements - "$release_app" > "$release_dir/app-signature.txt" 2>&1
```

`--no-sign` skips Tauri's signing step. Sign only the staged copy with the selected method. For Developer ID, verify the expected team and authority, secure timestamp, Hardened Runtime, and designated requirement. If future bundles introduce nested executable code, sign it inside out before sealing the outer app. For diagnostics releases, complete the [Sentry activation checks](DIAGNOSTICS.md) and use the same verified public build variables for the Mac build, the Arch workflow, and both web build stages. Inspect each output for the expected destinations. The checked-in `tauri:build` command produces the app bundle. Ordinary `tauri:dev` and `tauri:preview` commands use the Preview override. A disposable probe requires its own authorized identity.

Read `Contents/Info.plist` and confirm product name, bundle identifier, executable, and internal version against the selected source configuration. Run `lipo -archs` on that executable and require `arm64`. Record `vtool -show-build` output; do not claim an older macOS version is supported merely because the plist lists it. Record every staged bundle file's relative path and SHA-256, and inspect its complete contents, including symlinks, against the expected application resources. Never copy a running app's data directory into staging. The staging root contains only the application.

Release tag and internal application version are different identities: alpha.1 and alpha.2 used internal version `0.1.0`. Read and disclose the actual values rather than silently changing source while packaging. A version/configuration change belongs in a reviewed source change before the release build.

## Native Keychain access

WebKit protects persisted WebCrypto keys with an application-bound Keychain master key. A separate database or webview store does not isolate that key from other executables using the same application identity. Keep disposable probes out of both the release identity and ordinary Preview identity (`tech.barbajoe.scratchtree.preview`); use a distinct disposable identity covered by the current testing authorization. Never delete a master key or reset Keychain to make a build appear to pass.

Record the packaged build's designated requirement with `codesign -d -r-`. Ad-hoc builds can have different requirements after rebuilding, so a valid seal does not establish continued access to existing keys. Native OTP, key persistence, and relaunch checks remain separate release gates. Stable signing credentials and notarization still require their own authorization. [Apple code-signing guidance](https://developer.apple.com/library/archive/technotes/tn2206/) explains identity tracking.

If macOS requests Keychain access, identify the exact requesting build and item before advising the user. **Allow** authorizes an access; **Always Allow** adds that app to the relevant operation's trusted list and persists beyond one sign-in. It does not authorize every app. Never request the user's password through chat or promise an exact prompt count. Stop if the same request repeats after a persistent grant, or the requester or item differs from the verified one; investigate without removing protection. See [Apple's access-control documentation](https://developer.apple.com/documentation/security/access-control-lists).

## Package and inspect the DMG

The [Mac packaging script](../packaging/macos/build-dmg.py) wraps the staged app in the branded Finder layout. It renders the light artwork with a blue fade around the Root mark at both display scales. The artwork extends past the 652 × 369 window and fades to white so wider Finder tabs can reveal more of the background without moving the icons. The light background keeps Finder's dark filenames readable. The script also adds the native Applications shortcut. Sign the DMG after packaging.

![Finder window with Scratchtree on the left and a curved arrow pointing to Applications on the right](media/mac-installer.png)

_Mounted Apple Silicon DMG from a local packaging test._

```sh
release_label=${release_tag#v}
release_name="Scratchtree_${release_label}_aarch64.dmg"
release_dmg="$release_dir/assets/$release_name"
python3 -m venv "$release_dir/dmg-tools"
dmg_python="$release_dir/dmg-tools/bin/python"
"$dmg_python" -m pip install -r packaging/macos/requirements.txt
"$dmg_python" packaging/macos/build-dmg.py "$release_app" "$release_dmg" \
  > "$release_dir/create-dmg.log" 2>&1
if [ "$release_signing" = developer-id ]; then
  codesign --sign "$release_identity" --timestamp "$release_dmg"
  codesign --verify --strict --verbose=2 "$release_dmg"
  codesign --display --verbose=4 "$release_dmg" > "$release_dir/dmg-signature.txt" 2>&1
fi
```

If packaging is interrupted, use `hdiutil info` to identify any volume still associated with the `.scratchtree-dmg-*` work directory beside the output. Eject that volume before retrying.

### Notarize and staple the Developer ID DMG

Confirm the outer DMG signature has the expected Developer ID authority, team, and timestamp. Retain a pre-notarization hash to identify the exact bytes uploaded to Apple. Set `release_notary_profile` to the name of the authorized local Keychain profile outside this guide. Each new signed DMG needs its own notarization. The certificate and profile can be reused while valid.

```sh
test "$release_signing" = developer-id
: "${release_notary_profile:?Set the local notarization Keychain profile name}"
shasum -a 256 "$release_dmg" > "$release_dir/pre-notarization-sha256.txt"
test ! -e "$release_dir/notary-submission.json"
xcrun notarytool submit "$release_dmg" --keychain-profile "$release_notary_profile" \
  --output-format json > "$release_dir/notary-submission.json"
```

Keep the submission receipt. Apple processes uploads asynchronously. Check the existing submission if waiting times out. If an upload result is unclear, check history before considering another submission. A different build can be submitted separately while a prior build is pending. Review Apple's log and resolve any signing warnings before continuing. Keep all receipts and logs in the ignored release task folder.

```sh
release_submission=$(plutil -extract id raw "$release_dir/notary-submission.json")
xcrun notarytool wait "$release_submission" --keychain-profile "$release_notary_profile" \
  --timeout 20m --output-format json > "$release_dir/notary-result.json"
xcrun notarytool log "$release_submission" "$release_dir/notary-log.json" \
  --keychain-profile "$release_notary_profile"
test "$(plutil -extract status raw "$release_dir/notary-result.json")" = Accepted
```

After reviewing the log, staple the ticket to the same signed image. Compute the publication checksum from the final stapled file. Keep that file private through acceptance.

```sh
shasum -a 256 -c "$release_dir/pre-notarization-sha256.txt"
xcrun stapler staple "$release_dmg"
xcrun stapler validate "$release_dmg"
codesign --verify --strict --verbose=2 "$release_dmg"
spctl --assess --type open --context context:primary-signature --verbose=4 "$release_dmg"
```

### Inspect the exact final image

For the Developer ID path, require the stapled ticket and a Gatekeeper assessment of **Notarized Developer ID**. For both signing methods, verify the final image on a read-only mount.

```sh
hdiutil verify "$release_dmg" > "$release_dir/verify-dmg.log" 2>&1

release_mount="$release_dir/verify-mount"
mkdir "$release_mount"
release_mounted=false
release_cleanup() {
  if [ "$release_mounted" = true ]; then
    hdiutil detach "$release_mount" || return 1
    release_mounted=false
  fi
  if [ -d "$release_mount" ]; then rmdir "$release_mount"; fi
}
trap 'release_cleanup' EXIT
trap 'exit 1' HUP INT TERM
hdiutil attach -readonly -noautoopen -nobrowse \
  -mountpoint "$release_mount" -plist "$release_dmg" \
  > "$release_dir/attach-result.plist"
release_mounted=true
```

The trap detaches the successfully attached image if a later check exits or is interrupted. Keep it active through inspection. Equivalent verification scripts must use a cleanup/finally guard. If detachment fails, stop, retain the mount context, and resolve it without forcing unmounts. Check the returned mount point before reading it. Verify all of the following before uploading any release assets to GitHub:

1. The volume contains only the expected app, Applications shortcut, hidden Finder layout and background, and ordinary filesystem metadata. The shortcut is a symlink to `/Applications`.
2. The mounted app's complete file/symlink inventory matches staging, and all file hashes equal the recorded signed manifest. Check identifier, internal version, executable, and arm64 architecture again on the mounted app.
3. `codesign --verify --deep --strict` succeeds on the mounted application. For a Developer ID build, assessment of the mounted app must also report **Notarized Developer ID**.
4. There are no bundled notes, profiles, databases, exports, backups, credentials, or unrelated artifacts.
5. The image is detached successfully. Never leave a failed verification mount behind or upload after a failed check.

```sh
"$dmg_python" tests/native/macos-dmg-layout.py "$release_mount"
codesign --verify --deep --strict "$release_mount/Scratchtree.app"
if [ "$release_signing" = developer-id ]; then
  spctl --assess --type execute --verbose=4 "$release_mount/Scratchtree.app"
fi
release_cleanup
trap - EXIT HUP INT TERM
shasum -a 256 "$release_dmg" > "$release_dir/final-dmg-sha256.txt"
```

`hdiutil` may print deprecation notices on newer macOS versions. Record actual tool behavior and validate an alternative before changing the process.

### Accept the private Developer ID candidate

Use an isolated Mac environment and synthetic data. Test a fresh private download of the final image and compare its SHA-256 with `final-dmg-sha256.txt` before installation. Open the mounted Scratchtree volume in Finder if it does not open automatically. Check the normal window, then widen the Finder view past the artwork. Confirm the background fades into the margin and the icons stay aligned without requiring scrolling. Check that the instruction and arrow fit, both items and their labels are legible in Light and Dark appearances, and dragging Scratchtree onto Applications copies the app. Keep normal macOS security settings and download quarantine intact. Check the first launch. macOS may show its standard Internet download confirmation. A Gatekeeper block requiring a System Settings exception fails the Developer ID acceptance check. Keep managed-device restrictions separate from the normal launch result. [Apple's opening guidance](https://support.apple.com/en-us/102445)

For the first signed release, also replace the exact supported ad-hoc build in an isolated profile using the designated test account. Export a safety backup before replacement. Record the build identities and designated requirements, Keychain prompts, saved sign-in, local notes and drafts, sync, and an offline relaunch. Verify signed-to-signed update continuity on subsequent releases. Package checks alone cannot establish launch or retained account access. Keep the candidate private until applicable acceptance passes and publication is authorized.

## Stage the Arch Linux x86_64 Preview

For every app release, dispatch [Arch Preview](../.github/workflows/arch-preview.yml) on the verified `main` release commit with all optional inputs blank. This builds the new package and runs the regular smoke checks. Check the selected run’s event, branch, successful conclusion, and exact head SHA. Download the successful package and smoke artifacts for that run and attempt into the release task folder. Compare the recorded source commit and tree with the Mac build’s `source-identity.txt`. If `main` advances before dispatch and there is no successful run for the selected release commit, review the new `main` source and build both installers from it before staging.

Verify the package’s SHA-256 against its CI manifest and inspect the package metadata for `scratchtree-preview`, `x86_64`, and the release’s internal application version with the recipe’s Arch package revision. Review the smoke log for offline desktop launch, save and edit, and restart with exact Markdown. Check the workflow log for package installation and removal. Copy the verified `scratchtree-preview-<version>-<pkgrel>-x86_64.pkg.tar.zst` into `$release_dir/assets` and record the run URL and evidence in the release notes. Confirm that the exact source used for this build applies the Preview override with identifier `tech.barbajoe.scratchtree.preview`.

Describe Arch as an experimental signed-out Preview tested on virtual X11 with Arch WebKitGTK. The initial Preview defers native backup-dialog acceptance. Report the status of that check, Wayland, upgrades, and sync in the release notes. See the [Arch Preview guide](ARCH-PREVIEW.md) for installation and test scope.

### Verify the released Arch upgrade

After verifying the GitHub prerelease and its public downloads, set `older_arch_release` to the previous public Arch version. If the signed repository still serves an earlier version, use that version. Set `release_label` to the new version. Both inputs use numeric application versions without a leading `v`.

```sh
gh workflow run arch-preview.yml --ref main \
  -f older_release="$older_arch_release" -f newer_release="$release_label"
```

This checks the exact released package bytes against their published checksums. An isolated Arch x86_64 container creates a disposable signing key, enforces repository and package signatures in pacman, and verifies a saved note and unfinished draft across the upgrade under virtual X11. Check both package versions, their checksum evidence, and the successful upgrade in the uploaded results. Record the run URL and the versions in the release task notes. Retest the previous-to-new pair for each release. [Arch Preview CI evidence](ARCH-PREVIEW.md#what-ci-verifies)

A failed check blocks advancing the signed repository or its update offer. Run it against the published GitHub downloads before updating the signed repository.

### Stage a signed Arch repository snapshot

Use the reviewed Arch Preview package and its verified SHA-256 from CI. Use an Arch environment with GnuPG, libarchive, pacman tools, and a dedicated signing keyring. Use a separate disposable key when testing.

Provision the signing key on the signing machine once for the first authorized repository rollout. Reuse it for subsequent releases unless you are rotating it. [GnuPG key management](https://gnupg.org/documentation/manuals/gnupg/OpenPGP-Key-Management.html)

1. Create a separate GnuPG home with mode 0700. In that keyring, run `gpg --full-generate-key` interactively to create a dedicated signing key, and set its passphrase through the local prompt.
2. Record the full primary fingerprint from `gpg --fingerprint`. Export only that public certificate with `gpg --armor --export "$release_arch_fingerprint" > scratchtree-arch.asc`. Check that the export contains one key with the matching fingerprint.
3. Keep a secure offline backup of the signing key and its revocation certificate from `openpgp-revocs.d`. Keep release private keys and passphrases outside Git, release artifacts, and CI.

From the repository root, set `release_arch_keyring` to the absolute path of the authorized keyring. Set `release_arch_package` to the approved package path, `release_arch_sha256` to its manifest digest, and `release_arch_fingerprint` to the chosen key's full fingerprint. Use a new snapshot directory within the existing private release folder.

```sh
GNUPGHOME="$release_arch_keyring" bash packaging/arch/stage-signed-repo.sh \
  "$release_arch_package" "$release_arch_sha256" "$release_arch_fingerprint" \
  "$release_dir/arch-repository"
```

The helper checks the copied package's checksum, name, version, and architecture before signing. It verifies the detached package signature and both repository index signatures before making the completed snapshot available locally. Keep the exact package and its `.sig`, `scratchtree.db` and `scratchtree.db.sig`, and `scratchtree.files` and `scratchtree.files.sig` together. [Arch repository signing](https://man.archlinux.org/man/repo-add.8.en)

### Publish and verify a signed Arch repository update

The signed pacman repository is a standalone Netlify project at `https://scratchtree-arch.netlify.app`. Deploy only its static repository files. Use a draft deploy for prepublication verification, then promote that exact deploy. The Git-connected landing page and GitHub release downloads have their own paths.

1. Stage and verify the new package and both signed indexes as described above. Under the snapshot root, place the public key at `scratchtree-arch.asc` and place the package, its detached signature, and both index/signature pairs under `arch/x86_64/`. Retain the package and signature referenced by the previous public index during the transition. Keep a root `_headers` rule with `Cache-Control: no-cache` for `/arch/*`. Confirm that the [released-package upgrade check](#verify-the-released-arch-upgrade) passed.
2. Upload the complete snapshot to the standalone project as a [Netlify draft deploy](https://docs.netlify.com/deploy/create-deploys/). Dispatch Arch Preview with the older and newer release versions, the **draft HTTPS origin** (`https://<24-hex-deploy-id>--scratchtree-arch.netlify.app`), and the full fingerprint from the [installation guide](ARCH-PREVIEW.md#signed-repository-setup). Review the clean install and upgrade results before publishing.
3. Record the current production deploy ID, when present, and then promote the verified draft. Repeat the same dispatch with the production origin `https://scratchtree-arch.netlify.app`. Check the package and index signatures, installed versions, and note and draft retention. Record both run URLs and the published deploy ID. If production verification fails, restore the previous verified deploy when available and stop the rollout. Restoring the deploy does not downgrade systems that already installed the new package. Publish or advance an Arch in-app offer only after the live check passes and the channel is authorized.

```sh
gh workflow run arch-preview.yml --ref main \
  -f older_release="$older_arch_release" -f newer_release="$release_label" \
  -f repository_origin="$arch_repository_origin" \
  -f signer_fingerprint="$release_arch_fingerprint"
```

Keep the private signing key on the local signing machine. When the signing prompt's passphrase has been approved for storage in macOS Keychain, the local signer can reuse it while the Keychain is unlocked. CI receives only the public origin and fingerprint.

During planned rotation, announce the replacement fingerprint, verify that users can install from the newly signed snapshot, and then retire the prior key. If a key is compromised, pause publishing, publish its revocation, and tell users to remove it from pacman’s trusted keys.

## Desktop update candidates

Mac users on 0.3.1 or earlier install the current DMG to enable update checks. Scratchtree 0.3.2 introduced the Mac update channel, and its first feed advertised 0.3.2 itself. Configured Mac builds with the new menu command can check from **Scratchtree → Check for Updates…**, just below **About Scratchtree**. Local-only use makes no automatic update request. Eligible synced devices check when the workspace loads and at the top of the hour, with one catch-up opportunity after a delay. The footer appears only for a newer offer, and the user chooses when to update.

On Mac, **Review update** opens a confirmation dialog with any available release notes already visible. The screenshots use an earlier version of the interface, with synthetic notes and an example offer for version 0.2.9.

![Update available in the left sidebar, with the version and a full-width Update now button above the account controls](media/desktop-update-footer.png)

### Direct-download Mac updater

![Mac update dialog with the save-before-restart explanation, What’s new, Later, and Update and restart](media/desktop-update-mac.png)

- Set `SCRATCHTREE_MAC_UPDATE_ENDPOINT` to `https://scratchtree.barbajoe.tech/releases/mac.json` and `SCRATCHTREE_MAC_UPDATE_PUBKEY` to the release updater public key as exported by the signer. These are build-time inputs to the direct-download Mac release channel. Keep the corresponding private key and password in approved, backed-up local storage. The Developer ID certificate and Apple notarization remain separate requirements. Leave update inputs unset for ordinary builds without a feed.
- After acceptance and publication authorization, publish the versioned archive on the GitHub prerelease, verify its unauthenticated download against the accepted archive, and then publish the reviewed manifest from `website/mac-update.json` through the normal website deployment. For updater-disabled releases, keep the existing two-installer workflow. The Tauri manifest includes a numeric build version, optional plain-text `notes`, and a `platforms.darwin-aarch64` entry with an exact versioned GitHub archive URL and the matching signature. The expected filename is `Scratchtree-<version>-aarch64.app.tar.gz` under the corresponding `v<version>` tag. Prepare the archive from the final Developer ID-signed app with its own notarization ticket. Validate the app again after extraction. [Tauri updater guide](https://v2.tauri.app/plugin/updater/) · [Apple notarization workflow](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)
- Package a single `Scratchtree.app` root in the gzip tar. Use ordinary files and directories with unique ASCII paths. The archive must contain exactly one `Contents/Info.plist` for the selected identity and version, and one thin arm64 `Contents/MacOS/scratchtree` executable. The installer accepts up to 128 MiB compressed and 512 MiB expanded. Check the exact archive in packaged acceptance before publication.
- Bind the signature to the exact application version. For manual signing, use `pnpm exec tauri signer sign --app-version "$release_label" "$update_archive"` with the approved local signing inputs. Sign the final archive bytes. Verify the detached signature with the same public key embedded in the prior build and preserve the DMG and its checksum separately.
- For a private A-to-B probe, build both versions with the exact disposable bundle identity `tech.barbajoe.scratchtree.updater-probe` and a separate test updater key. Set the build-time endpoint to `http://127.0.0.1:<port>/mac.json` on a non-default port, serving only the synthetic manifest and archives on loopback. Use the same version-bound signature format and the archive at `/v<version>/Scratchtree-<version>-aarch64.app.tar.gz` on that same origin. The probe refuses redirects. Use only disposable data and an isolated app installation.
- Test version and signature mismatches, blocked saves, a network interruption, and a protected installation location. Verify that the probe relaunches with saved notes and drafts intact and an empty workspace Undo and Redo history. Verify Developer ID, Gatekeeper, Keychain continuity, and retained sign-in and sync separately for the notarized release build in an isolated macOS profile. Keep recovery installers and review backup compatibility before suggesting a downgrade.
- For menu acceptance, verify the exact native placement, local-only startup with zero feed requests, and manual current, available, and failure results. Check eligible startup and hour boundaries, delay or wake with a single overdue request, sign-out, and review/install overlap. Browser fixtures cover deterministic clocks and eligibility transitions. Native security and signed-in continuity have separate evidence.

#### Private alpha automatic checks

In private alpha builds without billing, check automatically for every signed-in account with sync enabled on that Mac. Verify a cold start, sync activation after startup, and the next local clock hour without any device grant. Closing and reopening the window keeps the workspace alive. Quit and relaunch to test a cold start. Sign-out and local recovery must stop automatic checks. Billing-enabled builds require verified paid or lifetime coverage with sync enabled.

Users on 0.4.8 without prior device setup need to use **Check for Updates…** or the DMG once to get this change. Verify automatic discovery from the updated build with a newer offer.

### Arch Preview handoff

![Arch update dialog with the pacman command, Later, and Copy update command](media/desktop-update-arch.png)

Set `SCRATCHTREE_ARCH_UPDATE_ENDPOINT` at build time only when the intended package repository is ready for testing. The HTTPS metadata describes `platform` as `linux-x86_64`, `package` as `scratchtree-preview`, a newer `version`, and optional plain-text `notes`. Scratchtree shows the package-manager action. The user installs through their configured pacman repository. Verify that normal system upgrades retain the package identity and existing notes and drafts. The existing Arch workflow builds with update discovery disabled. The package repository, its trust setup, and the build-time workflow configuration require separate acceptance before enabling this path publicly. [Arch Preview manual installation](ARCH-PREVIEW.md)

## Release notes, upload, and publication

Confirm publication is authorized before creating the GitHub draft and uploading any installer assets. A merged source or documentation PR does not grant publication authorization. An authorized release includes updating the public download links, reviewing and merging the metadata PR, and verifying the automatic Netlify deployment and public downloads. Complete that website handoff in the release task.

Write release notes inside the task folder. Include changes, exact source identity, actual verification/omissions, tested platform and account/synchronization limits, internal version, signing status, and installation instructions. Record the current BackupV8 contract and application identity. Earlier profiles and exports are not opened or migrated automatically. Link the [alpha.5 transfer procedure](../README.md#transfer-from-alpha5) when applicable. Keep the converter, old reader, and actual exports outside the product. Older offline work remains recoverable. Test native account/code persistence, offline reopen, sign-out/no-transport restart, two-client convergence, rejected-input recovery, and converted backup round trip before claiming those release features. Historical public alpha releases may be removed only under applicable task authorization and after a working recovery path exists.

Version 0.2.8 has separate checksum files. `SHA256SUMS.txt` verifies the notarized Mac DMG that replaced the original ad-hoc asset, and `SHA256SUMS-arch.txt` verifies the Arch package. New prereleases use one `SHA256SUMS.txt` covering both packages.

For an ad-hoc release, install the app in Applications, try opening it, click **Done** on the warning, then open **System Settings → Privacy & Security → Security** and click **Open Anyway**. Authenticate if prompted and confirm **Open**. Proceed only if you trust the download. Link [Apple's per-app opening instructions](https://support.apple.com/en-us/102445) and note that managed Macs may restrict opening. Do not prescribe disabling system-wide protections or removing quarantine attributes.

For a verified Developer ID release, describe the drag-to-Applications installation and the standard first-open confirmation. Document actual findings from the signed upgrade test separately from Gatekeeper. Update the public installation guidance when the signed installer is published. Keep the manual Mac download available alongside the updater. Mac App Store distribution has its own [discussion entry](../DISCUSSIONS.md#mac-app-store-distribution).

Stage only the approved files in `assets`. Set `arch_package_name` to the verified Arch package basename. For an updater-enabled release, set `release_updater_archive` to the basename of the verified signed archive, `Scratchtree-<version>-aarch64.app.tar.gz`. Keep its matching `.sig` beside it. The checksum, draft upload, and public download steps cover all selected assets.

```bash
shasum -a 256 -c "$release_dir/final-dmg-sha256.txt"
release_assets=("$release_name" "$arch_package_name")
if [ -n "${release_updater_archive:-}" ]; then
  release_assets+=("$release_updater_archive" "$release_updater_archive.sig")
fi
release_title="Scratchtree $release_label — Apple Silicon and Arch Preview"
(
  cd "$release_dir/assets"
  shasum -a 256 -- "${release_assets[@]}" > SHA256SUMS.txt
  gh release create "$release_tag" "${release_assets[@]}" SHA256SUMS.txt \
    --repo Barbacoa08/scratchtree --draft --prerelease --target "$release_commit" \
    --title "$release_title" --notes-file "$release_dir/release-notes.md"
)
draft_id=$(gh release view "$release_tag" --repo Barbacoa08/scratchtree --json databaseId --jq .databaseId)
gh api "repos/Barbacoa08/scratchtree/releases/$draft_id" > "$release_dir/draft-release.json"
gh release download "$release_tag" --repo Barbacoa08/scratchtree \
  --dir "$release_dir/download-check"
for asset in "${release_assets[@]}" SHA256SUMS.txt; do
  cmp "$release_dir/assets/$asset" "$release_dir/download-check/$asset"
done
```

Before publishing, verify the draft and prerelease flags, full target commit, exact asset names, uploaded state, byte counts, and asset digests against the local files. On failure, keep the release as a draft and resolve the issue. Use the GitHub connector where supported and the CLI for release binary transfers.

When these checks pass and publication is authorized:

```bash
gh release edit "$release_tag" --repo Barbacoa08/scratchtree \
  --draft=false --prerelease --latest=false
gh api "repos/Barbacoa08/scratchtree/releases/tags/$release_tag" \
  > "$release_dir/published-release.json"
git ls-remote --tags origin "refs/tags/$release_tag" "refs/tags/$release_tag^{}" \
  > "$release_dir/published-tag.txt"
mkdir "$release_dir/public-download"
for asset in "${release_assets[@]}" SHA256SUMS.txt; do
  curl --fail --location --silent --show-error \
    --output "$release_dir/public-download/$asset" \
    "https://github.com/Barbacoa08/scratchtree/releases/download/$release_tag/$asset"
  cmp "$release_dir/assets/$asset" "$release_dir/public-download/$asset"
done
(cd "$release_dir/public-download" && shasum -a 256 -c SHA256SUMS.txt)
```

Confirm public metadata has `draft: false` and `prerelease: true`, the tag resolves to the exact release commit, and the public assets match the verified draft. Run the [released Arch upgrade check](#verify-the-released-arch-upgrade) against those verified public downloads before advancing an enabled Arch repository. Preserve the release URL, artifact identities, verification output, and omissions locally. If post-publication checks fail, resolve the issue within the current authorization and preserve immutable assets and tags.

## Website links and automatic deployment (required)

A release is not complete when the GitHub assets alone are published. The release task includes the website handoff below; do not leave it for the user to request separately.

1. **Update links after publication is verified.** Update the root README's installation and release-notes links, the Arch Preview installation guide, and `website/release.json` (`version`, `downloadUrl`, `archDownloadUrl`, and `releaseUrl`) to the published tag and both packages. Show Arch users how to verify the package’s own entry in the published checksum manifest. Keep `testedOn` tied to observed platform evidence, and update other current-version guidance where necessary while preserving historical facts. Use exact tag and asset URLs. Prereleases are not reliably addressed by `releases/latest`. For an enabled Mac channel, update `website/mac-update.json` only after the public archive and signature have been verified. The feed may keep its previous version while a new installer is published.
2. **Review, check, and merge the metadata update.** Follow [CONTRIBUTING.md](../CONTRIBUTING.md): use a fresh task branch from current main, the applicable independent review, formatting and local-link checks, and `pnpm build:site`. Confirm the generated page has the intended version and links, then merge the reviewed PR into `main` as part of the authorized release. Record its merged commit separately from the immutable application release commit. A documentation-only follow-up does not require rebuilding or replacing the published app, DMG, or tag.
3. **Wait for the automatic production deployment.** The existing `scratchtree` Netlify project is linked to `Barbacoa08/scratchtree` through the Netlify GitHub App. Confirm builds are active on production branch `main`, with the checked-in `netlify.toml` using `pnpm build:site`, `website/dist`, and `netlify/functions`. After the merge, wait for the Git-triggered production deploy to finish, and verify that its source commit matches the merged metadata commit and that it is the currently published deploy. A deploy preview, an older successful deploy, or a manual CLI upload does not establish this automatic merge-to-production path. A routine release should not need a manual upload.
4. **Verify the public result and actual download.** Fetch both [scratchtree.barbajoe.tech](https://scratchtree.barbajoe.tech/) and [scratchtree.netlify.app](https://scratchtree.netlify.app/). Check that the pages show the intended release, their download and release-notes links match the published assets, and the static asset hashes match the reviewed local site build. Follow every installer link extracted from the live page, require a successful unauthenticated download for each, and compare each downloaded installer’s byte count and SHA-256 with the verified release artifacts and its published checksum manifest. For the Mac channel, also compare the live `/releases/mac.json` bytes with the reviewed build, confirm `Cache-Control: no-cache`, verify the referenced archive and detached signature without credentials, and confirm the installed version only offers strictly newer releases. Preserve the existing account-check function and private server settings; check native-origin preflight and a synthetic unknown-account response without reading or transmitting private allow-list entries or sending an OTP. Separate real-account acceptance remains subject to its existing authorization and evidence requirements.
5. **Record completion or resolve the failure.** Record the release URL, metadata PR/merged commit, Netlify deploy ID/source commit, public page/link results, and download checksum in the task evidence and final handoff. Do not report the full release complete until the GitHub publication, merged links, automatic production deployment, and live download checks all pass. If the automatic deployment fails or the page stays stale, inspect the build, repository connection, and published commit, and resolve the existing pipeline within the authorized scope. If a required permission or external blocker prevents completion, report the exact unfinished gate. Keep immutable release assets and tags unchanged while diagnosing website failures.

Never advertise synchronization, automatic updates, notarization, or wider platform support that the released build does not provide.

## Web editor deployment

The free editor has its own Netlify production project, `scratchtree-web`, at [app.scratchtree.barbajoe.tech](https://app.scratchtree.barbajoe.tech/). Use `scratchtree-web-staging` for isolated HTTPS acceptance with synthetic data. The landing site keeps its own project and desktop download workflow.

1. Run `pnpm build:sync-web` from the reviewed commit with staging variables cleared. Record `git rev-parse HEAD` and the `release` value in `.projects/public-web-sync-dist/app-release.json` separately. Upload only `.projects/public-web-sync-dist/`, including `_headers`, to an isolated draft on `scratchtree-web-staging`. Keep Pretty URLs disabled so Netlify serves the reviewed shell bytes. The [local-only Netlify configuration](../deploy/web/netlify.toml) runs `pnpm build:public-web`. Keep automatic builds from that configuration off the canonical host.
2. On staging, compare every served asset to the artifact, including the worker, and verify MIME types, the Content Security Policy, and cache headers. Confirm that the production editor refuses to open a library on a noncanonical origin. Use the isolated Catalog build with synthetic notes for sign-in, editing, offline reopen, and Catalog backup export and restore. Check exact release bytes in a disposable browser with the canonical origin served locally and outbound traffic blocked. Keep Chrome, Safari, and VoiceOver evidence separate from automated browser checks.
3. Keep the hosted app and the Mac updater on the old version until the [coordinated transfer](../DISCUSSIONS.md#moving-a-synced-library-to-the-new-storage-format) is authorized. Verify the [account service format](../deploy/account/README.md#production-sync-format-switch). Finish all saves, preserve drafts and recovery separately, verify an independent backup, sign out, and fully quit every old client. Stop scheduled V8 Trash maintenance and verify no run remains. Include every browser profile, installed web app, and offline tab. Keep all old data intact. Do not deploy the new web worker before this freeze.
4. In a disposable rehearsal only, exercise an installed V8 shell with a draft and a second tab. The V8 worker cannot stage a Catalog update. Close all tabs before changing workers. Once the new worker activates, it must refuse the old cached shell and offer explicit app file repair. Repair verifies the new shell under the editor lock and retains the earlier cache. An older local database still blocks editing. Keep that profile for recovery and use a clean profile only after the cloud copy has been verified. On failure, preserve the original profiles and both backups. Never clear site data to repair app files.
5. Keep frozen V8 profiles closed. Their next navigation can start the old app before the browser finds the replacement worker. Use a fresh browser profile for production verification. With production web deployment authorized and the handoff verified, publish the same artifact to `scratchtree-web`. Confirm trusted HTTPS and the release identity on the canonical host, offline preparation, the landing page’s **Open web app** action, and both downloads. A Catalog rollback must use a verified compatible Catalog shell and matching worker. Do not restore a V8 deployment over active Catalog libraries. Reversing storage requires the separate coordinated transfer procedure and preservation of every newer change.

### Catalog block to record upgrade

This coordinated procedure applies only to an existing Catalog block account. The V8 procedure above is separate. The default Mac and web builds still select blocks. Keep the upgrade off until the transfer, fallback, and release have separate approval.

1. Prepare the direct Mac build and `pnpm build:sync-web` with `SCRATCHTREE_RECORD_SYNC=1` in both build environments. Verify protocol 8 in both artifacts and the matching policy in the offline worker. Keep the Mac identity unchanged. Arch stays local. Keep distribution and automatic updates on hold. Rehearse an installed block profile, retained drafts, unresolved writes, and offline recovery with synthetic data. Verify a recovery build that reads records and preserves pending work.
2. Confirm all devices are online and fully synced, finish edits, export a verified backup, and preserve private drafts and recovery on each device. Keep users signed in. Quit the app fully on every Mac, including hidden windows, and close all web copies. Keep maintenance stopped. Recheck the source after outstanding requests have settled. Stop if an editor is missing, a device has unresolved work, or the source changes.
3. Archive the old cloud journal privately, verify an independent read, rehearse restoration, and [preflight all staged rows](../tests/scale-app/records/coordinated/README.md#transfer-contract) using an offline copy of the exact archive. Coordinate the [account service switch](../deploy/account/README.md#production-sync-format-switch) with the same `SCRATCHTREE_RECORD_SYNC=1` setting. Verify the service rejects old grants and requires the matching record format. This does not revoke in-flight writes or prevent direct provider access. Keep all editors closed.
4. With explicit migration permission, stage the reviewed rows and append the first record receipt and marker together. Preserve all older slots, block bodies, and any frozen pointer and release controls. Verify the reconstructed shared library and the retained original against the archive from a fresh reader. Never let the editor seed a new library to repair an incomplete transfer.
5. Install the verified DMG over the closed app on one Mac. Preserve the local profile and Keychain. Verify sign-in, notes, groups, Trash, drafts, and cold reopen. Repeat on the next Mac and confirm both directions. Update any web profiles through the supported worker update flow. Verify old copies remain blocked before opening distribution.

Before the first record receipt, stop on uncertainty and independently verify the complete old journal and the absence of a record commit before considering a block rollback. Keep staged rows and the archive for investigation. After the first record receipt, use a compatible record build and service. Never downgrade in place, delete the new rows, or restore an old snapshot over newer edits. A return to blocks requires a separately approved and verified reverse transfer including subsequent changes.

### Production sync builds and rollback

For the 0.7.0 transition, ship the compatible web and Mac readers before the account service starts issuing 14-day trials. Verify the original and new payment windows. Publish and verify the new public terms and pricing before deploying the account service, so no signup receives a shorter trial than advertised. Allow any longer terms granted during deployment to run their course. Older Mac versions and cached web editors cannot validate the new term. On the web, choose **Check for updates** and **Apply update**. On Mac, use the current version. Use **Check for Updates…** or download the current installer before starting sync. After issuing new terms, use only rollback builds that understand them. Keep the one-month cardless Paddle catalog templates and verify that the per-subscription checkout dates match the stored trial deadline.

Use the production profile for both the direct Mac build and the web editor. It pins the existing database and the isolated Scratchtree account service and includes registration. Clear staging variables, keep Sandbox settings out of production, and use the same approved diagnostics settings throughout the build. Never put provider credentials in a client build. Verify database capacity, admission policy, and the live account service before distribution.

For the direct Mac build, use `node scripts/diagnostics-native.mjs --sync` as shown above. Keep the signing, updater, and notarization checks. Leave the Arch command unchanged.

Before rollout, verify the account service, approved checkout host, and signed webhook delivery. For updates within one storage format, exercise an existing local profile with a synthetic draft through the update, sign-in cancellation, and offline reopening. For V8 to Catalog, follow the clean-profile procedure above. Confirm that the new worker and served headers match the page, including the early cancellation endpoint. Test account access, recovery, and billing separately using disposable staging identities. Keep the previous verified artifacts and service routes available. Keep verified billing-capable rollback artifacts for each platform and storage format. Preserve account access, plan management, libraries, and previously issued payment links when rolling back. Verify that the selected artifacts and service configuration work together, including any settings required by an older service.

The local-only web editor cannot open either attached or detached profiles, even after sign-out. A private Mac build can reconnect an existing attached cache without a billing check. Never deploy either as a shortcut to roll back a sync launch. Verify recovery with attached, signed-out, and offline profiles first.

Dexie verifies the code before Scratchtree grants access. Registration builds can request a Dexie identity independently of a Scratchtree access grant. Verify provider-side admission and seat limits separately, including existing clients with a cached session.
