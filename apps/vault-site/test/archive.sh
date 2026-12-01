#!/usr/bin/env bash
# Run against the packaged vault-site-build in PATH.
set -euo pipefail
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
record() {
	local tier=$1 id=$2 owner=$3 address=$4 text=$5
	mkdir -p "notes/$tier/sources"
	printf '%s\n' '---' 'status: active' "owner: $owner" "note_path: $address" '---' '~~~text' "$text" '~~~' '^s1' >"notes/$tier/sources/doc-$id.md"
}
record shared aa atlas 'vault/First/Start.md' '[[../Other Note#^s1|Read]] [[.gitignore.md]] [[Twin]] [[Private]] [[Foreign]] ![[Other Note]] <b>literal</b>'
record shared ab atlas 'vault/Other Note.md' 'Example'
record shared ac atlas 'vault/A/Twin.md' 'One'
record shared ad atlas 'vault/B/Twin.md' 'Two'
record shared ae atlas 'vault/.gitignore.md' 'Hidden file'
record shared af atlas 'vault/.obsidian/app.json.md' 'Hidden directory'
record shared ba river 'vault/Foreign.md' 'Foreign'
record personal ca atlas 'vault/Private.md' 'Restricted'
sed -i '/^status:/a cites: [src-cc, src-dd]' notes/shared/sources/doc-aa.md
echo 'Saved reference' >notes/shared/sources/src-cc.md
echo 'Private reference' >notes/personal/sources/src-dd.md
vault-site-build notes out
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import fs from 'node:fs';
const read = name => fs.readFileSync(`out/${name}`, 'utf8');
const index = JSON.parse(read('static/contentIndex.json'));
const root = 'shared/owners/atlas/vault';
const start = `${root}/first/start`;
assert.deepEqual(index[start].links.sort(), [`${root}/dot-gitignore`, `${root}/other-note`, 'shared/sources/src-cc']);
assert.equal(index[start].title, 'Start');
assert.ok(index[`${root}/dot-obsidian/app.json`]);
assert.ok(!index['shared/sources/doc-aa']);
assert.match(read('shared/sources/doc-aa.html'), /owners\/atlas\/vault\/first\/start/);
const article = read(`${start}.html`).split('<article')[1].split('</article>')[0];
assert.ok(article.includes('vault/First/Start.md'));
assert.ok(article.includes('other-note#^s1'));
assert.ok(article.includes('![[Other Note]]'));
assert.ok(!article.includes('<b>literal</b>'));
assert.ok(!article.includes('personal/owners/') && !article.includes('owners/river/'));
JS
record shared be atlas 'vault/dot-gitignore.md' 'Collision'
if vault-site-build notes invalid; then
	echo 'Expected duplicate canonical address to fail the build' >&2
	exit 1
fi
