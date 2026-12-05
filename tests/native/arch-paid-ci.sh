#!/usr/bin/env bash
# The installed app runs as the unprivileged smoke user. Its display, profile,
# and input files live only on this disposable GitHub-hosted runner.
set -euo pipefail
umask 077
inputs="${RUNNER_TEMP:?}/arch-private"
context="$RUNNER_TEMP/arch-paid-context"
container=scratchtree-arch-paid
marker="Arch staging sync ${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}"

build() {
  export SCRATCHTREE_STAGING_DATABASE_URL SCRATCHTREE_STAGING_ACCOUNT_URL
  SCRATCHTREE_STAGING_DATABASE_URL=$(cat "$inputs/database")
  SCRATCHTREE_STAGING_ACCOUNT_URL=$(cat "$inputs/accountUrl")
  export SCRATCHTREE_STAGING_REGISTRATION=off
  node tests/native/arch-paid-config.mjs > "$inputs/overlay.json"
  # The private staging origins are embedded in this disposable package.
  # Keep verbose bundler output and the binary on the runner.
  if ! pnpm exec tauri build --ci --no-sign --target x86_64-unknown-linux-gnu \
    --config src-tauri/tauri.preview.conf.json --config src-tauri/tauri.arch-preview.conf.json \
    --config "$inputs/overlay.json" -- --locked > "$inputs/build.log" 2>&1; then
    echo 'The staging Tauri build failed.'
    return 1
  fi
  mkdir "$context"
  shopt -s nullglob
  local bundles=(src-tauri/target/x86_64-unknown-linux-gnu/release/bundle/deb/*.deb)
  test "${#bundles[@]}" -eq 1
  cp "${bundles[0]}" "$context/scratchtree-preview.deb"
  local version digest
  version=$(dpkg-deb -f "${bundles[0]}" Version)
  [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
  test "$(dpkg-deb -f "${bundles[0]}" Architecture)" = amd64
  digest=$(sha256sum "${bundles[0]}" | cut -d ' ' -f 1)
  cp packaging/arch/{Dockerfile,PKGBUILD} "$context/"
  install -m 0644 tests/native/arch-paid-ui.py "$context/arch-paid-ui.py"
  cat >> "$context/Dockerfile" <<'DOCKER'
FROM installed-preview AS paid-staging
RUN pacman -S --noconfirm --needed at-spi2-core python-gobject openbox xdotool xclip xorg-server-xvfb xorg-xauth && useradd --uid 1000 --create-home smoke
COPY arch-paid-ui.py /usr/local/bin/arch-paid-ui.py
USER smoke
WORKDIR /home/smoke
DOCKER
  sudo podman build --pull=always --target paid-staging --tag "$container" \
    --build-arg "SCRATCHTREE_VERSION=$version" --build-arg "SCRATCHTREE_DEB_SHA256=$digest" "$context"
}

# Only public, fixed phase markers go to Actions. App output stays in the guest.
launch() {
  sudo podman run -d --name "$container" --cap-drop=all \
    -e "ARCH_PROBE_MARKER=$marker" "$container" sleep infinity >/dev/null
  sudo podman exec "$container" bash -ec '
    test "$(uname -m)" = x86_64
    test -r /usr/local/bin/arch-paid-ui.py
    test "$(stat -f -c %T /dev/shm)" = tmpfs
    mkdir -m 700 /dev/shm/probe
    test "$(pacman -Qoq /usr/bin/scratchtree-preview)" = scratchtree-preview
    grep -aFq tech.barbajoe.scratchtree.syncstagingarch /usr/bin/scratchtree-preview
    pacman -Q scratchtree-preview webkit2gtk-4.1
  '
  for name in account remote-note; do
    sudo podman exec -i "$container" sh -c 'umask 077; cat > "/dev/shm/probe/$1"' sh "$name" < "$inputs/$name"
  done
  sudo podman exec -d "$container" sh -c '
    umask 077
    dbus-run-session -- xvfb-run -a -s "-screen 0 1440x960x24" python /usr/local/bin/arch-paid-ui.py > /dev/shm/probe/ui.log 2>&1
    echo "$?" > /dev/shm/probe/exit-code.tmp
    mv /dev/shm/probe/exit-code.tmp /dev/shm/probe/exit-code
  '
  wait_for need-code 270
}

wait_for() {
  local flag=$1 deadline=$((SECONDS + $2))
  while ((SECONDS < deadline)); do
    if sudo podman exec "$container" test -f "/dev/shm/probe/$flag"; then return 0; fi
    if sudo podman exec "$container" test -f /dev/shm/probe/exit-code; then break; fi
    sleep 2
  done
  echo "The installed app did not reach $flag."
  # Print only known-safe status labels, never the account UI or program log.
  sudo podman exec "$container" sh -c 'grep -E "^PHASE: [a-z-]{1,48}$|^DRIVER: [0-9]{1,4}( [0-9]{1,4}){0,7}$" /dev/shm/probe/ui.log | tail -10' || true
  return 1
}

verify() {
  sudo podman exec -i "$container" sh -c 'umask 077; cat > /dev/shm/probe/code.tmp && mv /dev/shm/probe/code.tmp /dev/shm/probe/code' < "$inputs/code"
  wait_for done 690
  wait_for exit-code 20
  sudo podman exec "$container" sh -c 'test "$(cat /dev/shm/probe/exit-code)" = 0'
  echo "Paid status, remote note, saved upload, and relaunch verified on packaged Arch: $marker"
}

case "${1:-}" in
  build) build ;;
  launch) launch ;;
  verify) verify ;;
  *) exit 2 ;;
esac
