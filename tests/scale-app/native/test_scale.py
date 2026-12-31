"""Test the native launcher guards without invoking build or system tools."""

from pathlib import Path
import json
import plistlib
import tempfile
import unittest
from unittest.mock import patch

import scale


IDENTIFIER = scale.PREFIX + '0123456789abcdef' * 2
VERSION = '0.8.0'
REQUIREMENT = '# designated => cdhash H"synthetic"'


class ScaleGuards(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.output = Path(temp.name)
        self.run = self.output / 'runs' / IDENTIFIER
        self.app = self.run / (scale.NAME + '.app')
        self.plist = self.app / 'Contents/Info.plist'
        self.binary = self.app / 'Contents/MacOS' / scale.EXECUTABLE
        self.binary.parent.mkdir(parents=True)
        self.binary.write_bytes(b'Synthetic executable\0' + IDENTIFIER.encode())
        self.write_info(IDENTIFIER)

    def write_info(self, identifier):
        info = scale.bundle_info(IDENTIFIER, VERSION)
        info['CFBundleIdentifier'] = identifier
        self.plist.write_bytes(plistlib.dumps(info))

    def signature(self, identifier=IDENTIFIER, kind='adhoc'):
        return '\n'.join([
            f'Identifier={identifier}',
            f'Signature={kind}',
            'TeamIdentifier=not set',
            REQUIREMENT,
        ])

    def test_identity_requires_the_exact_generated_shape(self):
        self.assertEqual(scale.identity(IDENTIFIER), IDENTIFIER)
        for value in (
            'tech.barbajoe.scratchtree',
            'tech.barbajoe.scratchtree.preview',
            '../' + IDENTIFIER,
            IDENTIFIER + '\n',
            IDENTIFIER[:-1],
            scale.PREFIX + 'A' * 32,
        ):
            with self.subTest(value=value), self.assertRaises(scale.Refused):
                scale.identity(value)

    def test_network_policy_is_opt_in_and_distinct(self):
        env = {}
        self.assertEqual(scale.test_network(None, env), (scale.CSP, 'native-catalog'))
        self.assertEqual(env, {})
        db, account = 'https://fixture.dexie.cloud', 'https://catalog.invalid'
        policy = {'databaseUrl': db, 'accountUrl': account, 'register': False, 'policy': {}}
        with patch.object(scale, 'command', return_value=json.dumps(policy)):
            csp, marker = scale.test_network((db, account), env)
            with self.assertRaises(scale.Refused):
                scale.test_network((db, account + '/'), {})
        self.assertEqual(marker, 'native-catalog-sync')
        self.assertEqual(env['SCRATCHTREE_STAGING_REGISTRATION'], 'off')
        self.assertIn(f'connect-src ipc: http://ipc.localhost {db} {account};', csp)
        identifier = scale.SYNC_PREFIX + 'a' * 32
        self.assertEqual(scale.identity(identifier), identifier)
        with self.assertRaises(scale.Refused):
            scale.identity(identifier + 'x')

    def test_release_metadata_and_wrong_binary_fail_before_signature_tools(self):
        with patch.object(scale, 'command') as command:
            self.write_info('tech.barbajoe.scratchtree')
            with self.assertRaisesRegex(scale.Refused, 'bundle metadata'):
                scale.verify_bundle(self.app, IDENTIFIER, VERSION)
            self.write_info(IDENTIFIER)
            self.binary.write_bytes(b'Synthetic executable with a different ID')
            with self.assertRaisesRegex(scale.Refused, 'lacks the exact Scale identifier'):
                scale.verify_bundle(self.app, IDENTIFIER, VERSION)
            command.assert_not_called()

    def test_seal_cannot_introduce_the_only_copy_of_the_identifier(self):
        self.binary.write_bytes(b'Stale cargo output')
        with patch.object(scale, 'command') as command:
            with self.assertRaisesRegex(scale.Refused, 'lacks the exact Scale identifier'):
                scale.seal(self.app, IDENTIFIER)
            command.assert_not_called()
            self.binary.write_bytes(IDENTIFIER.encode())
            scale.seal(self.app, IDENTIFIER)
            command.assert_called_once()

    def test_refuses_wrong_architecture_and_wrong_signature(self):
        wrong_id = self.signature(identifier=IDENTIFIER[:-1] + '0')
        for results, message in (
            (['x86_64'], 'arm64'),
            (['arm64', '', wrong_id], 'signature'),
            (['arm64', '', self.signature(kind='unsealed')], 'signature'),
        ):
            with self.subTest(expect=message):
                with patch.object(scale, 'command', side_effect=results):
                    with self.assertRaisesRegex(scale.Refused, message):
                        scale.verify_bundle(self.app, IDENTIFIER, VERSION)

    def test_launch_reverifies_exact_build_and_rejects_a_modified_executable(self):
        digest = scale.binary_digest(self.binary, IDENTIFIER)
        (self.run / 'build.json').write_text(json.dumps({
            'identifier': IDENTIFIER,
            'version': VERSION,
            'executableSha256': digest,
            'requirement': REQUIREMENT,
        }), encoding='utf-8')
        results = ['arm64', '', self.signature(), '']
        with patch.object(scale, 'command', side_effect=results) as command:
            with patch('builtins.print'):
                scale.launch(self.output, IDENTIFIER)
            command.assert_called_with('Opening Scale', ['/usr/bin/open', self.app])
        with self.binary.open('ab') as executable:
            executable.write(b' modified')
        with patch.object(scale, 'command') as command:
            with self.assertRaisesRegex(scale.Refused, 'differs from the verified'):
                scale.launch(self.output, IDENTIFIER)
            command.assert_not_called()

    def test_build_environment_drops_account_and_signing_overrides(self):
        overrides = {
            'APPLE_SIGNING_IDENTITY': 'unavailable',
            'SCRATCHTREE_CATALOG_SYNC': '1',
            'TAURI_CONFIG': '{}',
        }
        with patch.dict(scale.os.environ, overrides):
            self.assertTrue(overrides.keys().isdisjoint(scale.local_environment()))


if __name__ == '__main__':
    unittest.main()
