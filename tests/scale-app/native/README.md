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

Use synthetic data only. Keep these apps, fixtures, and logs out of releases and Git. Scale starts locally and does not sign in. Leave Keychain settings and existing app profiles untouched.
