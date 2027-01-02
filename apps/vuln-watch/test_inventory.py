import json
import unittest
from unittest.mock import patch

import inventory
import watcher


class InventoryTests(unittest.TestCase):
    def test_remote_public_route_maps_only_the_observed_service_port(self):
        route = dict(backend_kind='remote_ip', hosts=['home.petalcat.dev'], backend_url='http://10.10.10.11:8123')
        for router, exposure, gap in [(dict(route, public=True), 'internet', None),
                                     (dict(route, public=False), 'unknown', None),
                                     (route, 'unknown', 'exposure unverified'),
                                     (dict(route, public=True, hosts=[]), 'unknown', 'exposure unverified'),
                                     (dict(route, public=True, backend_url='http://10.10.10.11:9999'), 'unknown', 'unmapped remote')]:
            with self.subTest(router=router):
                docker = json.dumps(dict(routers=[router], all_containers={}))
                core = json.dumps(dict(data=dict(version='2026.12.1', port=8123)))
                with patch.object(inventory, 'ssh', side_effect=[docker, OSError, core]), \
                     patch.object(inventory, 'run', side_effect=OSError), \
                     patch.object(inventory.urllib.request, 'urlopen', side_effect=OSError):
                    result = inventory.collect({'inventory': {'proxmox_token_file': '/dev/null'}})
                ha, = result['assets']
                self.assertEqual(ha['id'], '10.10.10.11:home-assistant')
                self.assertEqual(ha['exposure'], exposure)
                reasons = [g['reason'] for g in result['gaps'] if 'Traefik' in g['reason']]
                self.assertEqual(len(reasons), int(bool(gap)))
                if gap:
                    self.assertIn(gap, reasons[0])
                self.assertTrue(any('core pins unavailable' in g['reason'] for g in result['gaps']))
                alert = watcher.alert({'id': 'CVE-2026-111182'}, ha, 'open', '', False)
                self.assertEqual(alert.startswith('URGENT:'), exposure == 'internet')
                if exposure == 'internet':
                    self.assertIn('Traefik routes: home.petalcat.dev -> 10.10.10.11:8123', ha['evidence'])

    def test_public_route_binding_requires_both_name_and_endpoint(self):
        ha = inventory.asset('10.10.10.11', 'home-assistant', 'home-assistant', endpoint='10.10.10.11:8123')
        route = dict(hosts=['home.petalcat.dev'], backend_url='http://10.10.10.11:8123')
        for name, endpoint in [('home.petalcat.dev', '10.10.10.11:8124'), ('other', ha['endpoint'])]:
            inventory.map_remote_routes([route], [ha], [], {'public_routes': {name: endpoint}})
            self.assertEqual(ha['exposure'], 'unknown')
        settings = {'public_routes': {'home.petalcat.dev': ha['endpoint']}}
        inventory.map_remote_routes([dict(route, public=False)], [ha], [], settings)
        self.assertEqual(ha['exposure'], 'unknown')
        inventory.map_remote_routes([route], [ha], [], settings)
        self.assertEqual(ha['exposure'], 'internet')

    def test_truenas_endpoint_follows_api_url_without_changing_asset_id(self):
        self.assertEqual(inventory.service_endpoint('ws://storage.example/api'), 'storage.example:80')
        self.assertEqual(inventory.service_endpoint('wss://storage.example/api'), 'storage.example:443')
        url = 'wss://storage.example:9443/api/current'
        with patch.object(inventory, 'ssh', side_effect=OSError), \
             patch.object(inventory, 'run', side_effect=[OSError, 'key']), \
             patch.object(inventory, 'jsonrpc', return_value={'version': '1'}) as rpc, \
             patch.object(inventory.urllib.request, 'urlopen', side_effect=OSError):
            result = inventory.collect({'inventory': {'truenas_url': url, 'proxmox_token_file': '/dev/null'}})
        self.assertEqual(rpc.call_args.args[0], url)
        nas, = result['assets']
        self.assertEqual(nas['id'], '10.10.10.12:truenas')
        self.assertEqual(nas['endpoint'], 'storage.example:9443')

    def test_routing_and_actual_image_version(self):
        data = {'routers': [{'containers': ['web'], 'hosts': ['example.org']}],
                'all_containers': {'web': {'image': 'web:latest', 'image_id': 'sha256:old', 'state': 'running'},
                                   'db': {'image': 'db:15', 'image_id': 'sha256:db', 'state': 'running'}}}
        web, db = inventory.docker_assets(data, {'sha256:old': '1.2.3'})
        self.assertEqual(web['exposure'], 'internet')
        self.assertEqual(web['version'], '1.2.3')
        self.assertIn('actual image id: sha256:old', web['evidence'])
        self.assertEqual(db['exposure'], 'unknown')
        self.assertIsNone(db['version'])

    def test_ownership_repository_version_and_gateway(self):
        data = {'routers': [], 'all_containers': {
            'eli-web': {'image': 'ghcr.io/eli/server:latest', 'image_id': 'id', 'state': 'running'},
            'lishaduck-app': {'image': 'ghcr.io/lishaduck/app:latest', 'state': 'running'},
            'edge': {'image': 'traefik:v3', 'state': 'running'},
            'stopped': {'image': 'cloudflared:latest', 'state': 'exited'}}}
        web, app, edge, stopped = inventory.docker_assets(data, {'id': 'refs/tags/version/2026.5.7'})
        self.assertEqual((web['owner'], app['owner']), ('eli', 'eli'))
        self.assertEqual(web['image_repository'], 'ghcr.io/eli/server')
        self.assertEqual(web['version'], '2026.5.7')
        self.assertIn('actual image OCI version label: refs/tags/version/2026.5.7', web['evidence'])
        self.assertEqual(edge['exposure'], 'internet')
        self.assertEqual(stopped['exposure'], 'unknown')

    def test_failed_collection_preserves_previous_asset(self):
        old = inventory.asset('10.10.10.14', 'web', 'web', '1.0')
        old['observed_at'] = '2020-01-01T00:00:00+00:00'
        with patch.object(inventory, 'ssh', side_effect=OSError), patch.object(inventory, 'run', side_effect=OSError), patch.object(inventory.urllib.request, 'urlopen', side_effect=OSError):
            result = inventory.collect({'_previous_inventory': {'assets': [old]}})
        self.assertEqual(result['assets'][0]['version'], '1.0')
        self.assertEqual(result['assets'][0]['observed_at'], old['observed_at'])
        self.assertIn('stale: latest collection failed', result['assets'][0]['evidence'])
        self.assertTrue(any(g['host'] == '10.10.10.14' for g in result['gaps']))

    def test_truenas_key_is_never_sent_without_tls(self):
        # TrueNAS revokes an API key that arrives over plain HTTP.
        with patch.object(inventory, 'connect', side_effect=AssertionError('connected')):
            for url in ('http://10.10.10.12/api/current', 'ws://10.10.10.12/api/current'):
                with self.assertRaises(ValueError):
                    inventory.jsonrpc(url, 'key', 'system.info')


if __name__ == '__main__':
    unittest.main()
