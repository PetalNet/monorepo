"""Offline boundary tests, including saved public Caddy advisory responses."""
import copy
import imaplib
import json
import os
import tempfile
import time
import unittest
import urllib.request
from pathlib import Path
from unittest.mock import MagicMock, patch

import feeds
import inventory
import watcher

CID = 'CVE-2026-99999'
APP = 'cpe:2.3:a:vendor:widget:*:*:*:*:*:*:*:*'
OS = 'cpe:2.3:o:vendor:system:10:*:*:*:*:*:*:*'


def asset(identifier='one', version='1.2.3', **extra):
    return dict(id=identifier, host='host-' + identifier, product='Widget', version=version,
                cpes=[APP], packages=[], **extra)


def leaf(cpe=APP, vulnerable=True, **bounds):
    return dict(criteria=cpe, vulnerable=vulnerable, **bounds)


def cve(*nodes):
    return dict(id=CID, configurations=[dict(nodes=list(nodes))])


def kev(product='Widget'):
    return dict(vulnerabilities=[dict(cveID=CID, product=product, vendorProject='Vendor',
        shortDescription='Synthetic test only', requiredAction='Apply vendor update')])


class FeedTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name)

    def run_ingest(self, assets, *, catalog=None, nvd=None, osv=None, github=None, config=None):
        calls = []

        def get(client, source, url, payload=None, **kwargs):
            calls.append((source, url, payload))
            if source == 'kev':
                return catalog or {'vulnerabilities': []}
            if source == 'nvd':
                if callable(nvd):
                    return nvd(url)
                return {'vulnerabilities': [{'cve': nvd}]} if nvd else None
            if source == 'osv':
                return osv(payload) if callable(osv) else osv or {}
            if source == 'github':
                return github(url) if callable(github) else github or []
            self.fail(source)

        with patch.object(feeds._Client, 'get', get):
            result = feeds.ingest({'assets': assets}, config or {}, self.path)
        return result, calls

    def test_irrelevant_kev_is_excluded_and_not_queried(self):
        result, calls = self.run_ingest([asset()], catalog=kev('Other Product'))
        self.assertEqual([], result['advisories'])
        self.assertEqual(['kev'], [x[0] for x in calls])

    def test_kev_alias_without_range_is_unknown_with_action(self):
        result, _ = self.run_ingest([asset()], catalog=kev())
        record = result['advisories'][0]
        self.assertEqual('unknown', record['affected'][0]['verdict'])
        self.assertTrue(record['kev'])
        self.assertEqual('Apply vendor update', record['fix'])
        self.assertTrue(any(CID in gap for gap in result['gaps']))

    def test_unknown_version_cannot_prove_affected(self):
        for version in (None, '', 'unknown', '*', '-'):
            with self.subTest(version=version):
                a = asset(version=version)
                result = feeds.evaluate_nvd(cve(dict(cpeMatch=[leaf(versionEndExcluding='2.0')])), a, [a])
                self.assertEqual('unknown', result)

    def test_numeric_versions_and_exclusive_boundaries(self):
        record = cve(dict(cpeMatch=[leaf(versionStartIncluding='1.2.3', versionEndExcluding='1.10')]))
        for version, expected in [('1.2.2', 'unaffected'), ('1.2.3', 'affected'),
                                  ('1.9', 'affected'), ('1.10', 'unaffected'),
                                  ('1.3-rc1', 'unknown')]:
            with self.subTest(version=version):
                a = asset(version=version)
                self.assertEqual(expected, feeds.evaluate_nvd(record, a, [a]))

    def test_nested_and_environment_cannot_be_ignored(self):
        record = cve(dict(operator='AND', nodes=[
            dict(operator='OR', cpeMatch=[leaf(versionEndExcluding='2')]),
            dict(operator='OR', cpeMatch=[leaf(OS, vulnerable=False)])]))
        a = asset()
        self.assertEqual('unknown', feeds.evaluate_nvd(record, a, [a]))
        env = dict(id='os', host=a['host'], cpes=[OS], version='10')
        self.assertEqual('affected', feeds.evaluate_nvd(record, a, [a, env]))
        env['host'] = 'another-host'
        self.assertEqual('unknown', feeds.evaluate_nvd(record, a, [a, env]))
        env['host'] = a['host']
        env['cpes'] = [OS.replace(':10:', ':11:')]
        self.assertEqual('unaffected', feeds.evaluate_nvd(record, a, [a, env]))

    def test_or_environment_alone_cannot_prove_target_affected(self):
        a = asset(version='3')
        a['cpes'].append(OS)
        record = cve(dict(operator='OR', cpeMatch=[leaf(versionEndExcluding='2'), leaf(OS, False)]))
        self.assertEqual('unaffected', feeds.evaluate_nvd(record, a, [a]))

    def test_sibling_service_does_not_supply_target_vulnerable_version(self):
        a, b = asset(version='3'), asset('two', '1')
        b['host'] = a['host']
        record = cve(dict(cpeMatch=[leaf(versionEndExcluding='2')]))
        self.assertEqual('unaffected', feeds.evaluate_nvd(record, a, [a, b]))

    def test_osv_exact_query_only_affects_queried_asset_and_merges_alias(self):
        a, b = asset(), asset('two')
        a['packages'] = [dict(ecosystem='PyPI', name='widget', version='1.2.3')]
        b['packages'] = [dict(ecosystem='PyPI', name='widget', version='3.0')]
        queries = []

        def response(payload):
            queries.append(payload)
            if payload['version'] == '3.0':
                return {}
            return {'vulns': [dict(id='GHSA-2345-6789-abcd', aliases=[CID], summary='Test',
                affected=[dict(package=dict(ecosystem='PyPI', name='widget'),
                               ranges=[dict(events=[dict(fixed='2.0')])])])]}

        result, _ = self.run_ingest([a, b], osv=response, catalog=kev('Other Product'))
        self.assertEqual(dict(package=dict(ecosystem='PyPI', name='widget'), version='1.2.3'), queries[0])
        record = result['advisories'][0]
        self.assertEqual(CID, record['id'])
        self.assertEqual(['GHSA-2345-6789-abcd'], record['aliases'])
        self.assertEqual(['one'], [x['asset_id'] for x in record['affected']])
        self.assertEqual('affected', record['affected'][0]['verdict'])
        self.assertTrue(record['kev'])
        self.assertIn('2.0', record['fix'])

    def test_home_assistant_orjson_and_meteorjson_replacement(self):
        cid = 'CVE-2026-111182'
        ghsa = 'GHSA-8w9h-qcf8-jg86'
        query = dict(package=dict(ecosystem='PyPI', name='orjson'), version='3.13.0')

        def response(payload):
            if payload == query:
                return {'vulns': [dict(id='PYSEC-2026-4403', aliases=[cid, ghsa])]}
            return {}

        def core(version, extra=b''):
            ha = inventory.asset('10.10.10.11', 'home-assistant', 'home-assistant', version)
            with patch.object(urllib.request, 'urlopen') as fetch:
                fetch.return_value.__enter__.return_value.read.return_value = b'orjson==3.13.0\npackaging>=23.1\n' + extra
                inventory.ha_dependencies(ha)
                self.assertEqual(fetch.call_args.args[0], f'https://raw.githubusercontent.com/home-assistant/core/{version}/requirements.txt')
            mapping = dict(package_identities=[dict(ecosystem='PyPI', name='homeassistant')], repositories=['home-assistant/core'])
            for _ in range(2):  # Hourly scans reapply mappings to the daily snapshot.
                watcher.apply_mappings({'assets': [ha]}, {'asset_mappings': {ha['id']: mapping}})
            return ha

        old = core('2026.12.1')
        self.assertEqual([(p['name'], p['version']) for p in old['packages']],
                         [('homeassistant', '2026.12.1'), ('orjson', '3.13.0')])
        result, _ = self.run_ingest([old], osv=response)
        record, = result['advisories']
        self.assertEqual(record['id'], cid)
        self.assertEqual(record['affected'][0]['verdict'], 'affected')
        self.assertEqual(record['affected'][0]['asset_id'], old['id'])
        advisory = dict(ghsa_id=ghsa, vulnerabilities=[dict(package=dict(ecosystem='pip', name='orjson'),
                                                           vulnerable_version_range='>= 2.0.10, <= 3.13.0')])

        def github(url):
            parsed = urllib.parse.urlsplit(url)
            if parsed.path == '/repos/home-assistant/core/security-advisories':
                return []
            self.assertEqual(parsed.path, '/advisories')
            params = urllib.parse.parse_qs(parsed.query)
            self.assertEqual(params['ecosystem'], ['pip'])
            self.assertIn('orjson@3.13.0', params['affects'][0].split(','))
            return [advisory]

        result, _ = self.run_ingest([old], github=github)
        self.assertEqual(result['advisories'][0]['affected'][0]['verdict'], 'affected')

        tracked = dict(_tracked_osv=[dict(advisory=i, asset=old['id'], **query['package']) for i in (cid, CID)],
                       _tracked_advisories=[record])
        fixed = core('2026.12.2', b'meteorjson-orjson==0.1.0\nmeteorjson==3.13.0\n')

        def upstream(payload):
            if payload == query:
                return {'vulns': [*response(payload)['vulns'], dict(id=CID)]}
            return {}

        result, calls = self.run_ingest([fixed], osv=upstream, config=tracked, github=github)
        self.assertIn(query, [payload for source, _, payload in calls if source == 'osv'])
        checks = {r['id']: r['affected'][0] for r in result['advisories']}
        self.assertEqual(checks[cid]['verdict'], 'unaffected')
        self.assertIn('meteorjson 3.13.0 fixes colliding keys', checks[cid]['evidence'])
        self.assertEqual(checks[CID]['verdict'], 'unknown')
        result, _ = self.run_ingest([fixed], osv=upstream)
        self.assertEqual({r['id']: r['affected'][0]['verdict'] for r in result['advisories']},
                         {cid: 'unaffected', CID: 'unknown'})
        for fork, expected in [(None, 'unknown'), ({'vulns': [dict(id=cid)]}, 'affected')]:
            result, _ = self.run_ingest([fixed], config=tracked, osv=lambda p: fork if p['package']['name'] == 'meteorjson' else upstream(p))
            self.assertEqual({r['id']: r['affected'][0]['verdict'] for r in result['advisories']}[cid], expected)
        other = core('2026.12.2', b'meteorjson-orjson==0.1.0\nmeteorjson==3.12.0\n')
        result, _ = self.run_ingest([other], osv=upstream, config=tracked)
        self.assertEqual([r['affected'][0]['verdict'] for r in result['advisories']], ['unknown', 'unknown'])
        no_shim = core('2026.12.2', b'meteorjson==3.13.0\n')
        result, _ = self.run_ingest([no_shim], osv=response, config=tracked)
        self.assertEqual(result['advisories'][0]['affected'][0]['verdict'], 'affected')

    def test_global_github_normalizes_pypi_names_and_compares_exact_pins(self):
        a = asset(repositories=['home-assistant/core'])
        for pin, published in [('aiohttp_cors', 'AIOHTTP..Cors'), ('pyjwt', 'PyJWT')]:
            for version, expected in [('1.9.9', 'affected'), ('2.0.0', 'unaffected')]:
                a['packages'] = [dict(ecosystem='PyPI', name=pin, version=version, dependency=True)]

                def github(url):
                    if '/repos/' in url:
                        return []
                    self.assertTrue(url.startswith('https://api.github.com/advisories?'))
                    params = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
                    self.assertEqual(params['affects'], [pin.replace('_', '-') + '@' + version])
                    return [dict(ghsa_id='GHSA-2345-6789-abcd', vulnerabilities=[dict(
                        package=dict(ecosystem='pip', name=published), vulnerable_version_range='< 2.0.0')])]

                result, _ = self.run_ingest([a], github=github)
                self.assertEqual(result['advisories'][0]['affected'][0]['verdict'], expected)

    def test_global_github_accepts_url_references_through_real_cache(self):
        a = asset()
        a['packages'] = [dict(ecosystem='PyPI', name='PyJWT', version='2.0.0', dependency=True)]
        advisory = dict(ghsa_id='GHSA-pxh4-856f-4h89', references=[
            'https://github.com/jpadilla/pyjwt/security/advisories/GHSA-pxh4-856f-4h89'],
            vulnerabilities=[dict(package=dict(ecosystem='pip', name='pyjwt'),
                                  vulnerable_version_range='<= 2.13.0', first_patched_version='2.14.0')])
        with patch.object(urllib.request.OpenerDirector, 'open') as fetch:
            fetch.return_value.__enter__.return_value.read.side_effect = [b'{"vulnerabilities":[]}', b'{}', json.dumps([advisory]).encode()]
            for _ in range(2):
                result = feeds.ingest({'assets': [a]}, {}, self.path)
                self.assertEqual(result['advisories'][0]['affected'][0]['verdict'], 'affected')
            self.assertEqual(fetch.call_count, 3)

    def test_github_only_pyjwt_findings_need_complete_upgrade_check(self):
        # Relevant fields from GitHub's global affects=pyjwt@2.0.0 response.
        rows = [
            ('GHSA-pxh4-856f-4h89', None, '<= 2.13.0'),
            ('GHSA-jwrc-g2q2-pq5p', 'CVE-2026-102270', '<= 2.13.0'),
            ('GHSA-2gx3-rcp4-g85q', 'CVE-2026-101917', '<= 2.13.0'),
            ('GHSA-xgmm-8j9v-c9wx', 'CVE-2026-48526', '< 2.13.0'),
            ('GHSA-fhv5-28vv-h8m8', 'CVE-2026-48524', '>= 2.0.0, <= 2.12.1'),
            ('GHSA-ffqj-6fqr-9h24', 'CVE-2022-29217', '>= 1.5.0, < 2.4.0'),
        ]
        hits = [dict(ghsa_id=ghsa, cve_id=cve_id, vulnerabilities=[dict(
            package=dict(ecosystem='pip', name='pyjwt'), vulnerable_version_range=bounds)])
                for ghsa, cve_id, bounds in rows]
        a = asset(service='ha', exposure='internet')
        at = watcher.now()
        inv = dict(assets=[a], collected_at=at, gaps=[])
        db = watcher.database(self.path / 'github.sqlite')
        self.addCleanup(db.close)

        def scan(version, response):
            a['packages'] = [dict(ecosystem='PyPI', name='PyJWT', version=version, dependency=True)] if version else []
            config = {'_tracked_advisories': [json.loads(r[0]) for r in db.execute('SELECT payload FROM advisories')],
                      '_tracked_github': [dict(r) for r in db.execute('SELECT * FROM github_tracking')]}

            def github(url):
                self.assertEqual(urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)['affects'], ['pyjwt@' + version])
                return response

            result, _ = self.run_ingest([a], github=github, osv={}, config=config)
            return watcher.reconcile(db, inv, result, at, emit_digest=False)

        self.assertEqual(scan('2.0.0', hits)['opened'], 6)
        self.assertEqual(db.execute('SELECT count(*) FROM osv_tracking').fetchone()[0], 0)
        self.assertEqual(db.execute('SELECT count(*) FROM github_tracking').fetchone()[0], 6)
        for version, response in [(None, []), ('2.14.0', None), ('2.14.0', [{}]), ('2.14.0', hits[:1] * 100)]:
            self.assertEqual(scan(version, response)['closed'], 0)
        self.assertEqual(scan('2.14.0', [])['closed'], 6)
        self.assertTrue(all('PyPI/pyjwt@2.14.0' in row['evidence'] for row in watcher.report(db)['items']))
        self.assertEqual(scan('2.0.0', hits)['opened'], 6)

    def test_failed_refresh_does_not_make_empty_github_page_fresh(self):
        a = asset()
        a['packages'] = [dict(ecosystem='PyPI', name='widget', version='2', dependency=True)]
        config = dict(_tracked_github=[dict(advisory=CID, asset=a['id'], name='widget')])
        with patch.object(urllib.request.OpenerDirector, 'open') as fetch:
            page = fetch.return_value.__enter__.return_value
            page.headers = {}
            page.read.side_effect = [b'{"vulnerabilities": []}', b'{}', b'[]']
            result = feeds.ingest({'assets': [a]}, config, self.path)
            self.assertEqual(result['advisories'][0]['affected'][0]['verdict'], 'unaffected')
            cached = next(p for p in self.path.glob('*.json') if p.read_text() == '[]')
            os.utime(cached, (1, 1))
            fetch.side_effect = OSError
            for _ in range(2):
                result = feeds.ingest({'assets': [a]}, config, self.path)
                self.assertEqual(result['advisories'][0]['affected'][0]['verdict'], 'unknown')
                self.assertEqual(cached.stat().st_mtime, 1)

    def test_global_cursor_survives_cache_and_budget_limit(self):
        a = asset()
        a['packages'] = [dict(ecosystem='PyPI', name='widget', version='1', dependency=True)]
        config = dict(max_github_queries=1, _tracked_github=[dict(advisory=CID, asset=a['id'], name='widget')])
        urls = []

        def fetch(req, timeout):
            response = MagicMock()
            page = response.__enter__.return_value
            page.headers = {}
            if req.full_url == feeds.KEV:
                data = {'vulnerabilities': []}
            elif req.full_url == feeds.OSV:
                data = {}
            else:
                urls.append(req.full_url)
                if len(urls) == 1:
                    page.headers['Link'] = '<https://api.github.com/advisories?after=abc%2B%3D>; rel="next"'
                    data = [dict(withdrawn_at='2026-01-01')] * 100
                else:
                    data = [dict(cve_id=CID, vulnerabilities=[dict(package=dict(ecosystem='pip', name='widget'),
                                                                  vulnerable_version_range='< 2')])]
            page.read.return_value = json.dumps(data).encode()
            return response

        with patch.object(urllib.request.OpenerDirector, 'open', side_effect=fetch):
            for expected in ['unknown', 'affected', 'affected']:
                result = feeds.ingest({'assets': [a]}, config, self.path)
                self.assertEqual(result['advisories'][0]['affected'][0]['verdict'], expected)
        self.assertEqual(len(urls), 2)
        self.assertEqual(urls[1], urls[0] + '&after=abc%2B%3D')

    def test_failed_first_request_does_not_starve_unattempted_keys(self):
        assets = [asset('broken'), asset('healthy')]
        for a in assets:
            a['packages'] = [dict(ecosystem='PyPI', name=a['id'], version='1', dependency=True)]
        attempts = []

        def fetch(req, timeout):
            response = MagicMock()
            if req.full_url == feeds.KEV:
                data = {'vulnerabilities': []}
            else:
                osv = req.full_url == feeds.OSV
                name = (json.loads(req.data)['package']['name'] if osv else
                        urllib.parse.parse_qs(urllib.parse.urlsplit(req.full_url).query)['affects'][0].split('@')[0])
                attempts.append(('osv' if osv else 'github', name))
                if name == 'broken':
                    raise OSError
                data = {} if osv else []
            response.__enter__.return_value.headers = {}
            response.__enter__.return_value.read.return_value = json.dumps(data).encode()
            return response

        with patch.object(urllib.request.OpenerDirector, 'open', side_effect=fetch):
            for _ in range(2):
                feeds.ingest({'assets': assets}, dict(max_osv_queries=1, max_github_queries=1), self.path)
        self.assertEqual(attempts, [('osv', 'broken'), ('github', 'broken'), ('osv', 'healthy'), ('github', 'healthy')])

    def test_expired_budget_rotates_across_assets_and_batches_dependencies(self):
        assets = [asset('first'), asset('second')]
        for a in assets:
            a['packages'] = [dict(ecosystem='PyPI', name=a['id'] + str(i), version='1', dependency=True)
                             for i in range(3)]
        queries, batches = [], []

        def fetch(req, timeout):
            response = MagicMock()
            if req.full_url == feeds.KEV:
                data = {'vulnerabilities': []}
            elif req.full_url == feeds.OSV:
                queries.append(json.loads(req.data)['package']['name'])
                data = {}
            else:
                params = urllib.parse.parse_qs(urllib.parse.urlsplit(req.full_url).query)
                batches.append(params['affects'][0].split(','))
                data = []
            response.__enter__.return_value.read.return_value = json.dumps(data).encode()
            return response

        config = dict(max_osv_queries=3, max_github_queries=1, cache_ttl=0)
        with patch.object(urllib.request.OpenerDirector, 'open', side_effect=fetch):
            for _ in range(2):
                result = feeds.ingest({'assets': assets}, config, self.path)
                self.assertTrue(any('budget exhausted' in gap for gap in result['gaps']))
            self.assertEqual(queries, ['first0', 'first1', 'first2', 'second0', 'second1', 'second2'])
            self.assertEqual(batches, [['first0@1', 'first1@1', 'first2@1'], ['second0@1', 'second1@1', 'second2@1']])
            # Expire both cohorts, including the previously starved tail.
            feeds.ingest({'assets': assets[::-1]}, config, self.path)
            self.assertEqual(queries[-3:], ['first0', 'first1', 'first2'])
            self.assertEqual(batches[-1], batches[0])
            feeds.ingest({'assets': assets}, dict(config, cache_ttl=3600), self.path)
            self.assertEqual((len(queries), len(batches)), (9, 3))

    def test_tracked_osv_bindings_do_not_grow_across_runs(self):
        assets = [asset(service='widget', exposure='internal'), asset('two', service='widget', exposure='internal')]
        for a in assets:
            a['packages'] = [dict(ecosystem='PyPI', name='widget', version='1.2.3')]
        vuln = {'vulns': [dict(id='GHSA-2345-6789-abcd', aliases=[CID], summary='Test')]}
        at = watcher.now()
        inv = dict(collected_at=at, assets=assets, gaps=[])
        db = watcher.database(self.path / 'growth.sqlite')
        self.addCleanup(db.close)
        config = {}
        for _ in range(3):
            result, _ = self.run_ingest(assets, osv=vuln, config=config)
            watcher.reconcile(db, inv, result, at, emit_digest=False)
            config = {'_tracked_advisories': [json.loads(r[0]) for r in db.execute('SELECT payload FROM advisories')],
                      '_tracked_osv': [dict(r) for r in db.execute('SELECT * FROM osv_tracking')]}
        self.assertEqual(['one', 'two'], sorted(b['asset_id'] for b in config['_tracked_advisories'][0]['osv_bindings']))

    def test_vendor_bounds_require_explicit_package_binding(self):
        advisory = dict(ghsa_id='GHSA-2345-6789-abcd', vulnerabilities=[dict(
            package=dict(ecosystem='pip', name='widget'), vulnerable_version_range='>= 1, < 2',
            patched_versions='2.0')])
        config = dict(repositories={'one': ['vendor/widget']})
        result, _ = self.run_ingest([asset()], github=[advisory], config=config)
        self.assertEqual('unknown', result['advisories'][0]['affected'][0]['verdict'])
        config['vendor_packages'] = {'one': [dict(repository='vendor/widget', ecosystem='pip', name='widget', version='1.2')]}
        result, _ = self.run_ingest([asset()], github=[advisory], config=config)
        self.assertEqual('affected', result['advisories'][0]['affected'][0]['verdict'])

    def test_unsupported_vendor_range_is_unknown(self):
        for expression in ('^1.2', '< 2 || >= 3', '*', '', None):
            self.assertIsNone(feeds._range('1.2', expression))

    def test_no_description_matching(self):
        a = asset()
        record = cve(dict(cpeMatch=[leaf(APP.replace(':widget:', ':other:'))]))
        record['descriptions'] = [dict(lang='en', value='Widget 1.2.3 affected')]
        result, _ = self.run_ingest([a], catalog=kev(), nvd=record)
        self.assertEqual('unknown', result['advisories'][0]['affected'][0]['verdict'])

    def test_cache_failure_preserves_bytes_and_reports_gap(self):
        gaps = []
        client = feeds._Client({'cache_ttl': 0}, self.path, gaps)
        response = MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps(kev()).encode()
        with patch.object(client.opener, 'open', return_value=response):
            self.assertEqual(kev(), client.get('kev', feeds.KEV, required='vulnerabilities'))
        path = next(self.path.glob('*.json'))
        before = path.read_bytes()
        for effect in (OSError('secret must not leak'), None):
            with self.subTest(effect=effect):
                if effect:
                    context = patch.object(client.opener, 'open', side_effect=effect)
                else:
                    response.__enter__.return_value.read.return_value = b'{broken'
                    context = patch.object(client.opener, 'open', return_value=response)
                with context:
                    self.assertEqual(kev(), client.get('kev', feeds.KEV, required='vulnerabilities'))
                self.assertEqual(before, path.read_bytes())
        self.assertEqual(2, len(gaps))
        self.assertNotIn('secret', ' '.join(gaps))

    def test_nvd_public_requests_are_paced(self):
        client = feeds._Client({'cache_ttl': 0}, self.path, [])
        response = MagicMock()
        response.__enter__.return_value.read.return_value = b'{"vulnerabilities": []}'
        with patch.object(client.opener, 'open', return_value=response), \
             patch.object(feeds.time, 'monotonic', return_value=100), \
             patch.object(feeds.time, 'sleep') as sleep:
            client.get('nvd', feeds.NVD + '?cveId=' + CID)
            client.get('nvd', feeds.NVD + '?cveId=CVE-2026-99998')
        self.assertAlmostEqual(6.1, sleep.call_args_list[1].args[0])

    def test_cached_nvd_records_do_not_consume_the_query_budget(self):
        old, new = 'CVE-2026-11111', 'CVE-2026-22222'
        catalog = dict(vulnerabilities=[
            dict(cveID=cid, product='Widget', vendorProject='Vendor', dateAdded=added)
            for cid, added in ((old, '2026-01-01'), (new, '2026-02-01'))])
        def record(cid):
            return {'vulnerabilities': [{'cve': dict(cve(dict(cpeMatch=[leaf(versionEndExcluding='2.0')])), id=cid)}]}
        # The newest candidate was fetched two hours ago, inside the NVD cache window.
        cached = self.path / (feeds.hashlib.sha256((feeds.NVD + '?cveId=' + new).encode()).hexdigest() + '.json')
        cached.write_text(json.dumps(record(new)))
        two_hours_ago = time.time() - 7200
        os.utime(cached, (two_hours_ago, two_hours_ago))
        fetched = []
        def fetch(request, timeout):
            fetched.append(request.full_url)
            response = MagicMock()
            response.__enter__.return_value.read.return_value = json.dumps(record(old)).encode()
            return response
        kev_path = self.path / (feeds.hashlib.sha256(feeds.KEV.encode()).hexdigest() + '.json')
        kev_path.write_text(json.dumps(catalog))
        with patch.object(urllib.request.OpenerDirector, 'open', side_effect=fetch), \
             patch.object(feeds.time, 'sleep'):
            result = feeds.ingest({'assets': [asset(version='3.0')]}, {'max_nvd_queries': 1}, self.path)
        self.assertEqual([feeds.NVD + '?cveId=' + old], fetched)
        verdicts = {r['id']: r['affected'][0]['verdict'] for r in result['advisories']}
        self.assertEqual({old: 'unaffected', new: 'unaffected'}, verdicts)
        self.assertEqual(2, result['stats']['nvd'])

    def test_network_endpoint_allowlist_including_redirects(self):
        for url in ('http://api.osv.dev/v1/query', 'https://evil.test/',
                    'https://api.osv.dev/evil', 'https://api.osv.dev@evil.test/v1/query',
                    'https://user:password@api.osv.dev/v1/query'):
            self.assertFalse(feeds._allowed(url))
        handler = feeds._Redirects()
        with self.assertRaises(ValueError):
            handler.redirect_request(None, None, 302, '', {}, 'http://169.254.169.254/')

    def test_email_requires_dedicated_and_uses_readonly_peek(self):
        gaps = []
        with patch.object(imaplib, 'IMAP4_SSL') as factory:
            self.assertEqual(set(), feeds._email_ids(dict(host='mail.test'), gaps))
            factory.assert_not_called()
        password = self.path / 'password'
        password.write_text('private')
        mailbox = MagicMock()
        mailbox.select.return_value = ('OK', [])
        mailbox.uid.side_effect = [('OK', [b'1']),
            ('OK', [(b'1', b'Delivered-To: lab+vulns@mail.test\r\n\r\n')]),
            ('OK', [(b'1', (CID + ' private body').encode())])]
        factory = MagicMock()
        factory.return_value.__enter__.return_value = mailbox
        with patch.object(imaplib, 'IMAP4_SSL', factory):
            ids = feeds._email_ids(dict(host='mail.test', allowed_hosts=['mail.test'], dedicated=True,
                username='lab', password_file=str(password), recipient='lab+vulns@mail.test'), gaps)
        self.assertEqual({CID}, ids)
        mailbox.select.assert_called_once_with('INBOX', readonly=True)
        self.assertEqual(('search', None, 'HEADER', 'Delivered-To', '"lab+vulns@mail.test"'), mailbox.uid.call_args_list[0].args)
        self.assertEqual(('fetch', b'1', '(BODY.PEEK[]<0.262144>)'), mailbox.uid.call_args.args)
        self.assertNotIn('private', ' '.join(gaps))

    def test_substring_recipient_never_reads_body(self):
        password = self.path / 'password'
        password.write_text('private')
        mailbox = MagicMock()
        mailbox.select.return_value = ('OK', [])
        mailbox.uid.side_effect = [('OK', [b'1']), ('OK', [(b'1', b'Delivered-To: other-vulns@example.com\r\n\r\n')])]
        factory = MagicMock()
        factory.return_value.__enter__.return_value = mailbox
        with patch.object(imaplib, 'IMAP4_SSL', factory):
            ids = feeds._email_ids(dict(host='mail.test', allowed_hosts=['mail.test'], dedicated=True,
                username='lab', password_file=str(password), recipient='vulns@example.com'), [])
        self.assertEqual(set(), ids)
        self.assertEqual(2, mailbox.uid.call_count)

    def test_stale_environment_cannot_disprove_affected_application(self):
        app = asset()
        system = asset('os', '3.0')
        system.update(host=app['host'], cpes=['cpe:2.3:o:vendor:system:*:*:*:*:*:*:*:*'],
                      observed_at='2020-01-01T00:00:00+00:00')
        record = cve(dict(operator='AND', cpeMatch=[leaf(versionEndExcluding='2.0'),
            leaf('cpe:2.3:o:vendor:system:*:*:*:*:*:*:*:*', False, versionEndExcluding='2.0')]))
        self.assertEqual('unknown', feeds.evaluate_nvd(record, app, [app, system]))

    def test_stale_nvd_cache_produces_unknown_check(self):
        a = asset(version='3.0')
        def get(client, source, url, **kwargs):
            if source == 'kev':
                return kev()
            client.last_fresh = False
            return {'vulnerabilities': [{'cve': cve(dict(cpeMatch=[leaf(versionEndExcluding='2.0')]))}]}
        with patch.object(feeds._Client, 'get', get):
            result = feeds.ingest({'assets': [a]}, {}, self.path)
        self.assertEqual('unknown', result['advisories'][0]['affected'][0]['verdict'])

    def test_complete_osv_exclusion_resolves_prior_coordinate(self):
        a = asset(version='2.0')
        a['packages'] = [dict(ecosystem='PyPI', name='widget', version='2.0')]
        config = {'_tracked_advisories': [feeds._advisory(CID, affected=[
            dict(asset_id=a['id'], verdict='affected', evidence='OSV exact query: PyPI/widget@1.0')])],
            '_tracked_osv': [dict(advisory=CID, asset=a['id'], ecosystem='PyPI', name='widget')]}
        result, _ = self.run_ingest([a], config=config)
        self.assertEqual('unaffected', result['advisories'][0]['affected'][0]['verdict'])

    def test_persisted_vendor_rule_survives_next_feed_ingestion(self):
        a = asset(version='2.0')
        a.update(service='widget', exposure='internet', packages=[
            dict(ecosystem='PyPI', name='widget', version='2.0')])
        at = watcher.now()
        inv = dict(collected_at=at, assets=[a], gaps=[])
        path = self.path / 'vendor-restart.sqlite'
        db = watcher.database(path)
        original = feeds._advisory(CID, affected=[dict(
            asset_id=a['id'], verdict='affected', source='osv',
            package=dict(ecosystem='PyPI', name='widget'), evidence='old affected version')])
        watcher.reconcile(db, inv, dict(advisories=[original]), at, emit_digest=False)
        rules = [dict(id=CID, products=['Widget'], severity='HIGH', introduced='0',
                      fixed_by_major={'2': '2.0'}, summary='Reviewed vendor rule',
                      url='https://example.test/advisory', fix='Upgrade to 2.0')]
        overlaid = dict(advisories=[original])
        watcher.overlay_vendor_rules(overlaid, inv, rules)
        self.assertEqual(1, watcher.reconcile(db, inv, overlaid, at, emit_digest=False)['closed'])
        db.close()
        db = watcher.database(path)
        self.addCleanup(db.close)
        config = {'repositories': {a['id']: ['vendor/widget']},
                  '_tracked_advisories': [json.loads(r[0]) for r in db.execute('SELECT payload FROM advisories')],
                  '_tracked_osv': [dict(r) for r in db.execute('SELECT * FROM osv_tracking')]}
        advisory = dict(cve_id=CID, updated_at=at, vulnerabilities=[dict(
            package=dict(ecosystem='pip', name='widget'), vulnerable_version_range='< 2')])
        result, _ = self.run_ingest([a], github=[advisory], config=config)
        summary = watcher.reconcile(db, inv, result, at, emit_digest=False)
        self.assertEqual((0, 0, 'closed'), (summary['closed'], summary['open'],
                                          watcher.report(db)['items'][0]['status']))
        record = result['advisories'][0]
        self.assertEqual((at, 'Reviewed vendor rule'), (record['modified'], record['summary']))

    def test_unavailable_second_osv_binding_cannot_resolve(self):
        a = asset(version='2.0')
        a['packages'] = [dict(ecosystem='PyPI', name=n, version='2.0') for n in ['first', 'second']]
        config = {'_tracked_advisories': [feeds._advisory(CID)], '_tracked_osv': [
            dict(advisory=CID, asset=a['id'], ecosystem='PyPI', name=n) for n in ['first', 'second']]}
        def get(client, source, url, payload=None, **kwargs):
            if source == 'kev':
                return {'vulnerabilities': []}
            return {} if payload['package']['name'] == 'first' else None
        with patch.object(feeds._Client, 'get', get):
            result = feeds.ingest({'assets': [a]}, config, self.path)
        self.assertEqual('unknown', result['advisories'][0]['affected'][0]['verdict'])

    def test_unbound_github_packages_keep_tracked_findings_open(self):
        for bound_range in ('^1', '< 2'):
            for index, identity in enumerate((dict(ecosystem='pip', name='other'),
                                              dict(ecosystem='', name='other'),
                                              dict(ecosystem='pip', name=''))):
                with self.subTest(bound_range=bound_range, identity=identity):
                    a = asset(version='2.0')
                    a.update(service='widget', exposure='internet', packages=[
                        dict(ecosystem='PyPI', name='widget', version='2.0')])
                    at = watcher.now()
                    inv = dict(collected_at=at, assets=[a], gaps=[])
                    db = watcher.database(self.path / f'unbound-{bound_range[0]}-{index}.sqlite')
                    self.addCleanup(db.close)
                    original = feeds._advisory(CID, affected=[dict(
                        asset_id=a['id'], verdict='affected', source='osv',
                        package=dict(ecosystem='PyPI', name='widget'),
                        evidence='OSV exact query at 1.0')])
                    watcher.reconcile(db, inv, dict(advisories=[original]), at, emit_digest=False)
                    config = {'repositories': {a['id']: ['vendor/widget']},
                              '_tracked_advisories': [json.loads(r[0]) for r in db.execute('SELECT payload FROM advisories')],
                              '_tracked_osv': [dict(r) for r in db.execute('SELECT * FROM osv_tracking')]}
                    advisory = dict(cve_id=CID, vulnerabilities=[
                        dict(package=dict(ecosystem='pip', name='widget'), vulnerable_version_range=bound_range),
                        dict(package=identity, vulnerable_version_range='< 2')])
                    result, _ = self.run_ingest([a], github=[advisory], config=config,
                                              nvd=dict(id=CID))
                    summary = watcher.reconcile(db, inv, result, at, emit_digest=False)
                    record = next(r for r in result['advisories'] if r['id'] == CID)
                    self.assertEqual(('unknown', 0, 1, 'open'), (
                        record['affected'][0]['verdict'], summary['closed'], summary['open'],
                        watcher.report(db)['items'][0]['status']))

    def test_blank_repository_package_can_use_complete_tracked_exclusions(self):
        for bound_range in ('^1', '< 2'):
            with self.subTest(bound_range=bound_range):
                a = asset(version='2.0')
                a['packages'] = [dict(ecosystem='PyPI', name='widget', version='2.0')]
                advisory = dict(cve_id=CID, vulnerabilities=[
                    dict(package=dict(ecosystem='pip', name='widget'), vulnerable_version_range=bound_range),
                    dict(package=dict(ecosystem='', name=''), vulnerable_version_range='< 2')])
                config = {'repositories': {a['id']: ['vendor/widget']},
                          '_tracked_advisories': [feeds._advisory(CID)],
                          '_tracked_osv': [dict(advisory=CID, asset=a['id'], ecosystem='PyPI', name='widget')]}
                result, _ = self.run_ingest([a], github=[advisory], config=config, nvd=dict(id=CID))
                self.assertEqual('unaffected', result['advisories'][0]['affected'][0]['verdict'])
                config.pop('_tracked_osv')
                result, _ = self.run_ingest([a], github=[advisory], config=config)
                self.assertEqual('unknown', result['advisories'][0]['affected'][0]['verdict'])

    def test_saved_caddy_exclusions_retain_unbound_package_findings(self):
        fixture = json.loads(Path(__file__).with_name('fixtures').joinpath('caddy-reconciliation.json').read_text())
        a = asset(version=fixture['query']['version'])
        a.update(service='caddy', product='caddy', exposure='internet',
                 cpes=['cpe:2.3:a:caddyserver:caddy:*:*:*:*:*:*:*:*'],
                 evidence=['saved runtime observation'])
        a['packages'] = [dict(fixture['query']['package'], version=a['version'])]
        config = {'repositories': {a['id']: ['caddyserver/caddy']}}
        db = watcher.database(self.path / 'coverage.sqlite')
        self.addCleanup(db.close)
        at = watcher.now()
        inv = dict(collected_at=at, assets=[a], gaps=[])
        original = []
        for row in fixture['github']:
            cid = row.get('cve_id') or row['ghsa_id']
            original.append(feeds._advisory(cid, aliases=[row['ghsa_id']], affected=[dict(
                asset_id=a['id'], verdict='affected', source='osv',
                package=fixture['query']['package'], evidence='OSV exact query at 2.11.2')]))
        watcher.reconcile(db, inv, dict(advisories=original), at, emit_digest=False)
        config['_tracked_advisories'] = [json.loads(r[0]) for r in db.execute('SELECT payload FROM advisories')]
        config['_tracked_osv'] = [dict(r) for r in db.execute('SELECT * FROM osv_tracking')]
        result, _ = self.run_ingest([a], osv=fixture['osv'], github=fixture['github'], config=config,
                                  nvd=lambda url: fixture['nvd'][url.split('cveId=')[1]])
        summary = watcher.reconcile(db, inv, result, at, emit_digest=False)
        self.assertEqual((4, 3), (summary['closed'], summary['open']))
        items = watcher.report(db)['items']
        self.assertEqual({'CVE-2026-52845', 'CVE-2026-52846', 'GHSA-wwhq-w58m-w29c'},
                         {r['advisory'] for r in items if r['status'] == 'open'})
        self.assertEqual({'CVE-2026-55458', 'CVE-2026-52844', 'CVE-2026-45692', 'GHSA-gx7w-56w6-g48x'},
                         {r['advisory'] for r in items if r['status'] == 'closed'})
        self.assertEqual(3, summary['unknown'])
        self.assertTrue(all('all 1 tracked package bindings: unaffected' in r['evidence']
                            for r in items if r['status'] == 'closed'))
        self.assertTrue(any('unverified applicability' in gap and 'CVE-2026-52845' in gap
                            for gap in result['gaps']))

    def test_osv_negative_precedence_requires_complete_fresh_bindings(self):
        package = dict(ecosystem='PyPI', name='widget', version='2.0')
        advisory = dict(cve_id=CID, ghsa_id='GHSA-2345-6789-abcd', vulnerabilities=[dict(
            package=dict(ecosystem='pip', name='widget'), vulnerable_version_range='^1')])
        base = {'repositories': {'one': ['vendor/widget']},
                '_tracked_advisories': [feeds._advisory(CID, aliases=[advisory['ghsa_id']])],
                '_tracked_osv': [dict(advisory=CID, asset='one', ecosystem='PyPI', name='widget')]}
        cases = ['complete', 'second_complete', 'stale_osv', 'stale_github', 'stale_nvd', 'failed_osv',
                 'failed_nvd', 'missing_version', 'missing_binding', 'second_binding',
                 'duplicate_versions', 'duplicate_missing_version', 'affected',
                 'github_extra_package', 'github_other_version', 'untracked_advisory',
                 'pagination_limit', 'stale_page', 'github_affected', 'nvd_affected',
                 'duplicate_versions_reverse', 'duplicate_missing_version_reverse',
                 'github_later_failure', 'github_missing', 'github_stale_empty',
                 'github_pagination_limit', 'github_stale_lastpage', 'github_later_success']
        for case in cases:
            with self.subTest(case=case):
                a = asset(version='2.0')
                a['packages'] = [dict(package)]
                config = copy.deepcopy(base)
                github = copy.deepcopy(advisory)
                if case == 'missing_version':
                    a['packages'][0]['version'] = None
                if case in ('missing_binding', 'second_binding', 'second_complete'):
                    config['_tracked_osv'].append(dict(advisory=CID, asset='one', ecosystem='PyPI', name='other'))
                    if case != 'missing_binding':
                        a['packages'].append(dict(package, name='other'))
                if case.startswith('duplicate_'):
                    a['packages'].insert(0, dict(package, version=None if 'missing_version' in case else '1.0'))
                    if case.endswith('_reverse'):
                        a['packages'].reverse()
                if case == 'github_affected':
                    github['vulnerabilities'][0]['vulnerable_version_range'] = '>= 1, < 3'
                if case == 'github_extra_package':
                    github['vulnerabilities'].append(dict(package=dict(ecosystem='pip', name='other')))
                    a['packages'].append(dict(package, name='other'))
                if case == 'github_other_version':
                    config['vendor_packages'] = {'one': [dict(repository='vendor/widget', ecosystem='pip', name='widget', version='1.0')]}
                if case == 'untracked_advisory':
                    config['_tracked_osv'][0]['advisory'] = 'CVE-2026-99998'
                if case in ('pagination_limit', 'github_pagination_limit'):
                    config['max_pages'] = 1

                def get(client, source, url, payload=None, **kwargs):
                    client.last_fresh = case != 'stale_' + source
                    if source == 'kev':
                        return {'vulnerabilities': []}
                    if source == 'github':
                        if case == 'github_missing':
                            return None
                        if case == 'github_stale_empty':
                            client.last_fresh = False
                            return []
                        if case in ('github_later_failure', 'github_pagination_limit',
                                    'github_stale_lastpage', 'github_later_success'):
                            if url.endswith('page=1'):
                                return [github] * 100
                            if case == 'github_later_failure':
                                return None
                            client.last_fresh = case != 'github_stale_lastpage'
                            return []
                        return [github]
                    if source == 'nvd':
                        if case == 'failed_nvd':
                            return None
                        if case == 'nvd_affected':
                            return {'vulnerabilities': [dict(cve=cve(dict(cpeMatch=[leaf(versionEndExcluding='3')])))]}
                        return {'vulnerabilities': [dict(cve=dict(id=CID))]}
                    if case == 'failed_osv' or (case == 'second_binding' and payload['package']['name'] == 'other'):
                        return None
                    if case == 'pagination_limit':
                        return {'next_page_token': 'next'}
                    if case == 'stale_page' and 'page_token' not in payload:
                        client.last_fresh = False
                        return {'next_page_token': 'next'}
                    if case == 'affected' or (case.startswith('duplicate_versions') and payload['version'] == '1.0'):
                        return {'vulns': [dict(id=CID)]}
                    return {}

                with patch.object(feeds._Client, 'get', get):
                    result = feeds.ingest({'assets': [a]}, config, self.path)
                record = next(r for r in result['advisories'] if r['id'] == CID)
                expected = ('unaffected' if case in ('complete', 'second_complete', 'github_later_success') else
                            'affected' if case in ('affected', 'duplicate_versions', 'duplicate_versions_reverse',
                                                  'github_affected', 'nvd_affected') else 'unknown')
                self.assertEqual(expected, record['affected'][0]['verdict'])

    def test_stale_empty_osv_cache_alone_cannot_prove_remediation(self):
        a = asset(version='2.0')
        a['packages'] = [dict(ecosystem='PyPI', name='widget', version='2.0')]
        config = {'_tracked_osv': [dict(advisory=CID, asset=a['id'], ecosystem='PyPI', name='widget')]}

        def get(client, source, url, payload=None, **kwargs):
            client.last_fresh = source != 'osv'
            return {'vulnerabilities': []} if source == 'kev' else {}

        with patch.object(feeds._Client, 'get', get):
            result = feeds.ingest({'assets': [a]}, config, self.path)
        self.assertEqual('unknown', result['advisories'][0]['affected'][0]['verdict'])

    def test_vendor_open_range_conflicting_with_fixed_release_is_unknown(self):
        a = asset(version='11.17.4')
        a['packages'] = [dict(ecosystem='npm', name='directus', version='11.17.4')]
        advisory = dict(ghsa_id='GHSA-g65h-35f3-x2w3', cve_id='CVE-2024-34709', vulnerabilities=[
            dict(package=dict(ecosystem='npm', name='directus'),
                 vulnerable_version_range='>=10.10.0', patched_versions='10.11.0')])
        result, _ = self.run_ingest([a], github=[advisory], config={'repositories': {a['id']: ['directus/directus']}})
        self.assertEqual('unknown', result['advisories'][0]['affected'][0]['verdict'])

    def test_query_budget_reports_unknown(self):
        kev_path = self.path / (feeds.hashlib.sha256(feeds.KEV.encode()).hexdigest() + '.json')
        kev_path.write_text(json.dumps(kev()))
        with patch.object(urllib.request.OpenerDirector, 'open') as fetch:
            result = feeds.ingest({'assets': [asset()]}, {'max_nvd_queries': 0}, self.path)
        fetch.assert_not_called()
        self.assertEqual('unknown', result['advisories'][0]['affected'][0]['verdict'])
        self.assertIn('nvd: network query budget exhausted; no cached data', result['gaps'])

    def test_nix_package_is_a_mapping_gap_not_an_empty_coverage_success(self):
        a = asset()
        a['packages'] = [dict(ecosystem='Nix', name='openssl', version='3.0')]
        result, calls = self.run_ingest([a])
        self.assertEqual(['kev'], [c[0] for c in calls])
        self.assertTrue(any('unsupported ecosystem Nix' in x for x in result['gaps']))

    def test_missing_cpe_identity_is_unknown_even_with_description(self):
        a = asset()
        a['cpes'] = []
        self.assertEqual('unknown', feeds.evaluate_nvd(cve(dict(cpeMatch=[leaf()])), a, [a]))

    def test_invalid_schema_does_not_replace_cache(self):
        client = feeds._Client({'cache_ttl': 0}, self.path, [])
        response = MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps(kev()).encode()
        with patch.object(client.opener, 'open', return_value=response):
            client.get('kev', feeds.KEV, required='vulnerabilities')
            response.__enter__.return_value.read.return_value = b'{"vulnerabilities": "bad"}'
            self.assertEqual(kev(), client.get('kev', feeds.KEV, required='vulnerabilities'))
        self.assertEqual(kev(), json.loads(next(self.path.glob('*.json')).read_text()))

    def test_osv_pagination_is_followed(self):
        a = asset()
        a['packages'] = [dict(ecosystem='PyPI', name='widget', version='1.2.3')]
        def response(payload):
            if 'page_token' not in payload:
                return {'next_page_token': 'next'}
            return {'vulns': [dict(id=CID)]}
        result, calls = self.run_ingest([a], osv=response)
        self.assertEqual(CID, result['advisories'][0]['id'])
        self.assertEqual(2, len([c for c in calls if c[0] == 'osv']))


if __name__ == '__main__':
    unittest.main()
