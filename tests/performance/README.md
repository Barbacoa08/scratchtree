# Move destination timing

Run from the repository root with the pinned [development toolchains](../../README.md#run-and-verify). The opt-in `move-timing` build mounts the production Workspace with the checked-in synthetic library of 19,500 items in memory. It writes `.projects/move-timing-dist`, disables service worker registration, and bypasses account and persistent note storage. Run on an idle machine with the native window visible.

```sh
mkdir -p .projects/move-timing
pnpm exec playwright install webkit
pnpm exec vite build --mode move-timing
node tests/performance/move-timing.mts webkit --output .projects/move-timing/webkit.json
```

For the actual Mac WKWebView, build the optimized disposable app and use its separate identity. The ad-hoc signature only seals this test bundle. The runner checks the bundle identifier, signature, executable, and architecture before starting it.

```sh
timing_dir="$PWD/.projects/move-timing"
mkdir -p "$timing_dir"
CARGO_TARGET_DIR="$timing_dir/target" pnpm exec tauri build --ci --no-sign \
  --bundles app --target aarch64-apple-darwin \
  --config tests/performance/tauri.move-timing.conf.json
app="$timing_dir/target/aarch64-apple-darwin/release/bundle/macos/Scratchtree Move Timing.app"
codesign --force --sign - --identifier tech.barbajoe.scratchtree.movesearch.timing "$app"
node tests/performance/move-timing.mts mac --app "$app" --output "$timing_dir/mac.json"
```

Each run uses loopback port 4613 and collects 20 fresh sessions by default. `--sessions 1` checks harness setup. A cold sample starts at the first **M** dispatch after the source card is selected. Each session then repeats the selective exact-title query, the broad `note` query with at least 18,999 hits, and the absent query four times, reopening the dialog between rounds. Timing ends after the ready listbox shows the expected selected result or empty state and two animation frames have elapsed. This includes a display opportunity and excludes startup and fixture loading. DOM event dispatch and the synthetic repository isolate the Move interaction from OS input delivery, real accounts, and native persistence.

The first selective query is measured separately because it can wait for the initial search index. Each round also starts a broad query and dispatches a different query as soon as the listbox reports that it is busy. Those rapid-input samples measure the newest selective or absent query through the correct settled display. The runner keeps all samples and reports nearest-rank p50 and p95 in milliseconds for each phase. A run fails when the selected result is wrong, the page is hidden at a timing boundary, or a p95 exceeds the local regression budget.

| Phase                    | p95 budget |
| ------------------------ | ---------: |
| First M                  |     500 ms |
| Reopen M                 |     250 ms |
| First selective query    |     450 ms |
| Warm selective query     |     100 ms |
| Broad query              |     250 ms |
| Absent query             |     100 ms |
| Rapid broad to selective |     200 ms |
| Rapid broad to absent    |     200 ms |

The JSON includes the source commit, a SHA-256 of tracked build inputs captured when the timing bundle is built, and a SHA-256 of the Mac executable or the WebKit static output. Record the machine model alongside that JSON when comparing performance. The budgets allow overhead on the reference machine. Treat failures on different hardware as a reason to rerun and inspect the measurements under comparable conditions.

# Sidebar search timing

The opt-in `sidebar-timing` mode mounts the production Workspace with a validated synthetic library of 19,500 items in memory. It disables service-worker registration and bypasses account and persistent note storage. An augmented copy of the checked-in very-large fixture includes 120 long, styled body matches and 19,000 matches for a near-limit query. The runner captures exact rendered counts and the IDs of all displayed cards. Keep the native window visible and the machine idle.

Build an optimized disposable Mac bundle from a clean commit with the pinned toolchains. The identity isolates it from the release and Preview profiles. The runner verifies the ad-hoc signature, bundle identifier, executable name, and architecture before launch. It accepts samples from builds with clean timing inputs and records the source fingerprint for comparison across platforms.

```sh
sidebar_dir="$PWD/.projects/sidebar-timing"
mkdir -p "$sidebar_dir"
CARGO_TARGET_DIR="$sidebar_dir/target" pnpm exec tauri build --ci --no-sign \
  --bundles app --target aarch64-apple-darwin \
  --config tests/performance/tauri.sidebar-timing.conf.json
app="$sidebar_dir/target/aarch64-apple-darwin/release/bundle/macos/Scratchtree Sidebar Timing.app"
codesign --force --sign - --timestamp=none \
  --identifier tech.barbajoe.scratchtree.sidebarsearch.benchmark "$app"
python3 tests/performance/sidebar-native.py mac --app "$app" \
  --commit "$(git rev-parse HEAD)" --out "$sidebar_dir/mac"
```

For Arch, build the same commit for `x86_64-unknown-linux-gnu` with the [Arch Preview toolchains and packaging](../../docs/ARCH-PREVIEW.md). Pass both `--config tests/performance/tauri.sidebar-timing.conf.json` and `--config src-tauri/tauri.arch-preview.conf.json` to the Tauri build. The second overlay supplies the Debian bundle and pacman executable name. Package that exact Debian file with `packaging/arch/PKGBUILD`, then install only that timing package in an isolated Arch environment with Python, Openbox, and Xvfb. The timing launcher expects the pacman-installed `/usr/bin/scratchtree-preview`, and the webview verifies the timing build's disposable identifier. This launch uses a fresh XDG profile per process. The isolated Arch test environment needs only loopback connectivity during the timings.

```sh
dbus-run-session -- xvfb-run -a -s '-screen 0 1440x960x24' \
  python3 tests/performance/sidebar-native.py arch \
  --commit SOURCE_COMMIT --out sidebar-timing-arch
```

Each run opens 20 fresh processes. Use `--sessions 1` for setup checks and a new output directory for each run. Query measurements start at DOM input, validate the count and ordered IDs, and end two animation frames after the expected display. The rapid burst sends six edits on a nominal 30 ms cadence and reports both actual and scheduled final-input latency. Cold is the first query of a fresh workspace and excludes startup and fixture loading. The acknowledgement and incoming-snapshot phases start when the synthetic repository returns the changed snapshot. They measure an already open search replacing its stale results, followed by a separate query proving the new saved source is indexed. This exercises production controller snapshot handling without real account traffic, native persistence, or OS keyboard delivery.

The runner records raw samples, the build's tracked-input SHA-256, the executable checksum, the platform, and nearest-rank p50 and p95. The regression budget is 100 ms p95 for warm absent, broad, near-limit, and scheduled rapid input. Review cold, original disclosure, acknowledged edits, and incoming snapshots separately from that budget.
