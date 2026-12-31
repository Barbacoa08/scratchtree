# Scratchtree Scale on Mac

Use Scale to exercise the catalog editor in a native WKWebView with a disposable library. The launcher builds from the current checkout. Use the [pinned development toolchain](../../../README.md#run-and-verify), Python 3.9 or newer, and Apple Silicon. Install the locked dependencies and cache the Rust crates before building. Cargo runs offline.

From the Scratchtree root, check the launcher guards without building or opening the app.

```sh
python3 -B -m unittest discover -s tests/scale-app/native
```

Build a fresh app.

```sh
python3 tests/scale-app/native/scale.py build
```

Each build gets a new `tech.barbajoe.scratchtree.scale…` identifier. The launcher prints the command to open the exact app. Add `--launch` to `build` to open it immediately after verification. To reopen the same library, quit with Command+Q and use the printed `launch` command again. Building again creates a separate empty profile. Run one frontend build at a time in a checkout because SvelteKit shares its generated directory.

The launcher embeds the local `native-catalog` frontend in a debug host with an IPC-only connection policy. It verifies the bundle metadata, arm64 executable, ad-hoc signature, and exact executable digest before opening. Build logs and app bundles stay under the ignored `.projects/scale/native/` directory. The build record includes the checkout's HEAD, whether it has local changes, executable digest, and signing requirement. If the checkout has local changes, record them alongside the run. macOS keeps each disposable profile under its unique app identity, outside the bundle directory.

## Exercise the editor

Restore a [checked-in synthetic backup](../../fixtures/library-backups/README.md) using **Restore backup** in Scale. For example, create the small fixture in the local output folder.

```sh
gzip -dc tests/fixtures/library-backups/small.json.gz > .projects/scale/native/small.json
```

Choose that file, inspect the preview, and confirm the replacement. Open a tree, search for a known note, save an edit with a unique synthetic marker, and wait for it to appear in the saved card before quitting. Reopen the same verified app and check that the exact text is available. These steps exercise native storage, backup import, and reopen. The [shared browser workloads](../README.md#check-the-two-workload-sizes) separately cover the 100 MiB and 1 GiB shapes.

Use synthetic data only. Keep these apps, fixtures, and logs out of releases and Git. By default, Scale starts locally with no sign-in controls. Leave Keychain settings and existing app profiles untouched.

## Check an existing test account

The optional Mac sync probe is for a dedicated Dexie test database and an isolated account service. Use a pre-enrolled synthetic account with sync access. Use an ordinary sandbox account service configured for `tauri://localhost`. Before launch, verify that `SCRATCHTREE_CATALOG_SETUP` is unset and `SCRATCHTREE_SIGNUP_ENABLED` is off on that service. A status check can start setup on a service that allows signup. The separate web setup service rejects this origin during startup. The probe disables registration, trial setup, and update offers. Do not use a real account or a production service.

```sh
python3 tests/scale-app/native/scale.py build --test-sync "$SCRATCHTREE_STAGING_DATABASE_URL" "$SCRATCHTREE_STAGING_ACCOUNT_URL"
```

Supply both canonical HTTPS origins without paths or trailing slashes. The launcher uses the same validated origins for the embedded frontend and its network policy. This build uses a fresh `tech.barbajoe.scratchtree.catalogsync…` identity and a separate debug-only frontend marker. Verify the identifier, digest, and two test origins in the build record before launch. The app can request its own WebCrypto key when signing in or reopening a signed-in profile.

The saved Mac session waits for the system prompt without a 30-second cutoff. The SDK can also wait for an initial identity pull during startup. Test a fully initialized session offline and separately check a first pull interrupted before it finished. During a delayed attempt, choose **Open local notes** and verify that no note transfer starts. This cancels the app’s wait. A provider request that already started can still finish. If the saved session cannot open, **Try again** retries the same profile. **Open local notes** opens the account’s local notes for this launch without connecting or signing out. Confirm that the next launch retries the original session.

Check local save and export before signing in. After sign-in, compare a unique synthetic note with a second test client, quit after confirmation, and reopen the same build. Check that sign-out keeps local notes, and that a signed-out restart does not open the account transport. Record the subject, test resources, intended lifetime, cleanup, and any key storage prompts privately. Stop if the app requests a change to Keychain access controls.
