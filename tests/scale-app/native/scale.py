#!/usr/bin/env python3
"""Build and open a disposable Scratchtree Scale app on Apple Silicon."""

import argparse
from contextlib import contextmanager
import fcntl
from hashlib import sha256
import json
import mmap
import os
from pathlib import Path
import platform
import plistlib
import re
import shutil
import subprocess
import sys
from uuid import uuid4


ROOT = Path(__file__).resolve().parents[3]
OUTPUT = Path('.projects/scale/native')
FRONTEND = Path('.projects/native-catalog-dist')
PREFIX = 'tech.barbajoe.scratchtree.scale'
SYNC_PREFIX = 'tech.barbajoe.scratchtree.catalogsync'
NAME = 'Scratchtree Scale'
EXECUTABLE = 'ScratchtreeScale'
TARGET = 'aarch64-apple-darwin'
CSP = (
    "default-src 'self'; connect-src ipc: http://ipc.localhost; "
    "style-src 'self' 'unsafe-inline'; img-src 'self' data:; script-src 'self'"
)


class Refused(Exception):
    pass


def require(condition, message):
    if not condition:
        raise Refused(message)


def identity(value):
    require(
        any(re.fullmatch(re.escape(prefix) + r'[0-9a-f]{32}', value) for prefix in (PREFIX, SYNC_PREFIX)),
        'Expected an exact disposable Scale identifier.',
    )
    return value


def directory(path, create=False):
    if create:
        path.mkdir(mode=0o700, exist_ok=True)
    require(
        path.is_dir() and not path.is_symlink(), 'Expected a local Scale directory.'
    )
    return path


def regular(path):
    require(path.is_file() and not path.is_symlink(), 'Expected a local Scale file.')
    return path


def json_file(path):
    return json.loads(regular(path).read_text(encoding='utf-8'))


def local_environment():
    # Use the selected toolchain and caches, without app, signing, or updater overrides.
    return {
        name: os.environ[name]
        for name in (
            'PATH', 'HOME', 'TMPDIR', 'CARGO_HOME', 'RUSTUP_HOME', 'RUSTUP_TOOLCHAIN',
            'DYLD_FALLBACK_LIBRARY_PATH', 'DEVELOPER_DIR', 'SDKROOT', 'LANG', 'LC_ALL',
        )
        if name in os.environ
    }


def command(label, args, *, env=None, log=None):
    try:
        result = subprocess.run(
            args,
            cwd=ROOT,
            env=local_environment() if env is None else env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE if log is None else log,
            stderr=subprocess.STDOUT,
            text=True,
            check=False,
        )
    except FileNotFoundError:
        raise Refused(f'{label} could not start. Check the local toolchain.') from None
    log_hint = ' See build.log.' if log else ''
    require(result.returncode == 0, f'{label} failed.{log_hint}')
    return (result.stdout or '').strip()


@contextmanager
def local_build_lock(output):
    fd = os.open(output / 'build.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Refused('Another Scale build is using this checkout.') from None
        yield


def bundle_info(identifier, version):
    return {
        'CFBundleIdentifier': identity(identifier),
        'CFBundleExecutable': EXECUTABLE,
        'CFBundleName': NAME,
        'CFBundleDisplayName': NAME,
        'CFBundlePackageType': 'APPL',
        'CFBundleShortVersionString': version,
        'CFBundleVersion': version,
        'NSHighResolutionCapable': True,
    }


def binary_digest(path, identifier):
    digest = sha256()
    with regular(path).open('rb') as binary:
        with mmap.mmap(binary.fileno(), 0, access=mmap.ACCESS_READ) as contents:
            require(
                contents.find(identity(identifier).encode()) >= 0,
                'The executable lacks the exact Scale identifier.',
            )
            contents.seek(0)
            while True:
                chunk = contents.read(1024 * 1024)
                if not chunk:
                    break
                digest.update(chunk)
    return digest.hexdigest()


def verify_bundle(app, identifier, version, expected_digest=None):
    contents = directory(directory(app) / 'Contents')
    info = plistlib.loads(regular(contents / 'Info.plist').read_bytes())
    require(
        info == bundle_info(identifier, version),
        'The Scale bundle metadata differs from this run.',
    )
    binary = regular(directory(contents / 'MacOS') / EXECUTABLE)
    digest = binary_digest(binary, identifier)
    require(
        expected_digest is None or digest == expected_digest,
        'The Scale executable differs from the verified build.',
    )
    require(
        command('Architecture check', ['/usr/bin/lipo', '-archs', binary]) == 'arm64',
        'Expected an arm64 Scale executable.',
    )
    command(
        'Signature verification',
        ['/usr/bin/codesign', '--verify', '--deep', '--strict', app],
    )
    signature = command(
        'Signature inspection',
        ['/usr/bin/codesign', '--display', '--verbose=2', '--requirements', '-', app],
    )
    require(
        {f'Identifier={identifier}', 'Signature=adhoc', 'TeamIdentifier=not set'}
        <= set(signature.splitlines()),
        'Expected the exact disposable ad-hoc signature.',
    )
    # codesign output includes an absolute path. Keep only its requirement.
    requirement = next(
        (
            line
            for line in signature.splitlines()
            if line.startswith(('designated => ', '# designated => '))
        ),
        None,
    )
    require(requirement, 'The Scale signature has no designated requirement.')
    return digest, requirement


def test_network(origins, env):
    if not origins:
        return CSP, 'native-catalog'
    database, account = origins
    env.update({
        'SCRATCHTREE_NATIVE_CATALOG_SYNC': '1',
        'SCRATCHTREE_STAGING_DATABASE_URL': database,
        'SCRATCHTREE_STAGING_ACCOUNT_URL': account,
        'SCRATCHTREE_STAGING_REGISTRATION': 'off',
    })
    # Reuse the exact service-origin validation the frontend build uses.
    policy = json.loads(command(
        'Scale test origin validation',
        ['node', '--input-type=module', '--eval',
         "import {nativeCatalogSyncConfig} from './scripts/staging-sync.mjs';"
         "console.log(JSON.stringify(nativeCatalogSyncConfig(process.env)))"],
        env=env,
    ))
    require(
        policy and policy['databaseUrl'] == database and policy['accountUrl'] == account
        and not policy['register'] and not policy['policy'].get('setup'),
        'Use canonical staging service origins without trailing slashes.',
    )
    connections = f'http://ipc.localhost {database} {account};'
    return CSP.replace('http://ipc.localhost;', connections), 'native-catalog-sync'


def build(output, origins=None):
    env = local_environment()
    csp, marker = test_network(origins, env)
    identifier = identity((SYNC_PREFIX if origins else PREFIX) + uuid4().hex)
    run = directory(output / 'runs' / identifier, create=True)
    log_path = run / 'build.log'
    print(f'Building {identifier}. See {log_path.relative_to(ROOT)}.', flush=True)
    settings = json_file(ROOT / 'src-tauri/tauri.conf.json')
    version = settings['version']
    require(re.fullmatch(r'\d+\.\d+\.\d+', version), 'Expected a numeric app version.')
    source = command('Source revision check', ['/usr/bin/git', 'rev-parse', 'HEAD'])
    dirty = bool(command('Source status check', ['/usr/bin/git', 'status', '--porcelain']))
    if (ROOT / FRONTEND).exists() or (ROOT / FRONTEND).is_symlink():
        directory(ROOT / FRONTEND)
    with log_path.open('x', encoding='utf-8') as log:
        command(
            'Native catalog frontend build',
            ['node', 'node_modules/vite/bin/vite.js', 'build', '--mode', 'native-catalog'],
            env=env,
            log=log,
        )
        directory(ROOT / FRONTEND / '_app')
        require(
            json_file(ROOT / FRONTEND / '_app/version.json')
            == {'version': marker},
            'Expected the embedded native-catalog frontend.',
        )
        config = {
            'identifier': identifier,
            'productName': NAME,
            'build': {
                'frontendDist': '../' + FRONTEND.as_posix(),
                'devUrl': None,
                'beforeDevCommand': None,
                'beforeBuildCommand': None,
            },
            'app': {'security': {'csp': csp}},
            'bundle': {'active': False},
        }
        target = directory(output / 'target', create=True)
        command(
            'Native host build',
            [
                'cargo', 'build', '--offline', '--locked', '--target', TARGET,
                '--target-dir', target, '--manifest-path', 'src-tauri/Cargo.toml',
                '--profile', 'dev', '--features', 'tauri/custom-protocol',
            ],
            env={
                **local_environment(), 'TAURI_CONFIG': json.dumps(config),
                # The disposable dev build needs no separate strip tool.
                'CARGO_PROFILE_DEV_DEBUG': '0', 'CARGO_PROFILE_DEV_STRIP': 'none',
                'CARGO_INCREMENTAL': '0',
            },
            log=log,
        )
    app = run / f'{NAME}.app'
    macos = app / 'Contents/MacOS'
    macos.mkdir(parents=True)
    shutil.copy2(regular(target / TARGET / 'debug/scratchtree'), macos / EXECUTABLE)
    info = bundle_info(identifier, version)
    (app / 'Contents/Info.plist').write_bytes(plistlib.dumps(info))
    seal(app, identifier)
    digest, requirement = verify_bundle(app, identifier, version)
    (run / 'build.json').write_text(
        json.dumps(
            {
                'identifier': identifier,
                'version': version,
                'head': source,
                'dirty': dirty,
                'frontend': marker,
                'testOrigins': origins,
                'executableSha256': digest,
                'requirement': requirement,
            },
            indent=2,
        ) + '\n',
        encoding='utf-8',
    )
    print(f'Verified {app.relative_to(ROOT)}.')
    return identifier


def seal(app, identifier):
    # codesign adds its own copy of the identifier. Check the compiler
    # output before that happens, while the generated ID is unique.
    binary_digest(app / 'Contents/MacOS' / EXECUTABLE, identifier)
    command(
        'Local ad-hoc seal',
        [
            '/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none',
            '--identifier', identifier, app,
        ],
    )


def launch(output, identifier):
    run = directory(directory(output / 'runs') / identity(identifier))
    manifest = json_file(run / 'build.json')
    require(
        manifest['identifier'] == identifier, 'The Scale build belongs to another run.'
    )
    app = run / f'{NAME}.app'
    digest = manifest['executableSha256']
    require(
        re.fullmatch(r'[0-9a-f]{64}', digest), 'Expected a verified Scale executable digest.'
    )
    _, requirement = verify_bundle(app, identifier, manifest['version'], digest)
    require(
        requirement == manifest['requirement'],
        'The signing requirement differs from the verified build.',
    )
    if identifier.startswith(SYNC_PREFIX):
        require(manifest.get('frontend') == 'native-catalog-sync', 'Missing sync marker.')
        print(f"Scale uses test sync with {manifest.get('testOrigins')}.", flush=True)
    command('Opening Scale', ['/usr/bin/open', app])
    print(f'Opened {identifier}.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='action', required=True)
    build_parser = commands.add_parser('build', help='build a fresh disposable app')
    build_parser.add_argument(
        '--launch', action='store_true', help='open the exact verified app'
    )
    build_parser.add_argument(
        '--test-sync', nargs=2, metavar=('DEXIE_ORIGIN', 'ACCOUNT_ORIGIN'),
        help='use an isolated existing test account with two dedicated HTTPS origins',
    )
    launch_parser = commands.add_parser('launch', help='reopen a verified app')
    launch_parser.add_argument('identifier')
    args = parser.parse_args()
    require(
        platform.system() == 'Darwin' and platform.machine() == 'arm64',
        'Scale needs Apple Silicon macOS.',
    )
    require(Path.cwd().resolve() == ROOT, 'Run from the Scratchtree repository root.')
    if args.action == 'launch':
        identity(args.identifier)
    creating = args.action == 'build'
    output = ROOT
    for part in OUTPUT.parts:
        output = directory(output / part, create=creating)
    if creating:
        directory(output / 'runs', create=True)
        with local_build_lock(output):
            identifier = build(output, args.test_sync)
        if args.launch:
            launch(output, identifier)
        else:
            script = Path(__file__).resolve().relative_to(ROOT)
            print(f'Launch with python3 {script} launch {identifier}')
    else:
        launch(output, args.identifier)


if __name__ == '__main__':
    try:
        main()
    except Refused as error:
        sys.exit(f'Scale: {error}')
    except (OSError, ValueError, KeyError, TypeError, plistlib.InvalidFileException):
        sys.exit('Scale: Could not read, build, or verify the local Scale files.')
