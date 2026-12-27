import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import Module from 'node:module';
import test from 'node:test';

// Run from the repo root, with the candidate Git revision as RELEASE_REV.
// Only tag calculation runs: the action's GitHub/runner entrypoint is excluded.
const yaml = execFileSync('git', ['show', `${process.env.RELEASE_REV || 'HEAD'}:.github/workflows/release.yml`], {encoding:'utf8'});
const pin = yaml.match(/uses: docker\/metadata-action@([a-f0-9]{40})/)[1];
const response = await fetch(`https://raw.githubusercontent.com/docker/metadata-action/${pin}/dist/index.cjs`);
assert.equal(response.status, 200);
const bytes = Buffer.from(await response.arrayBuffer());
console.log('metadata action pin and bundle SHA256:', pin, createHash('sha256').update(bytes).digest('hex'));
const bundle = bytes.toString('utf8');
const prefix = bundle.match(/var \w+=7,(\w+)=class \w+\{static\{i\(this,"Meta"\)\}/);
assert.ok(prefix, 'pinned metadata class marker');
const end = bundle.indexOf('static shortSha(', prefix.index);
assert.ok(end > prefix.index);
const classEnd = bundle.indexOf(';eae(async()=>', end);
assert.ok(classEnd > end);
const metadataModule = new Module('pinned-metadata.cjs');
try {
  metadataModule._compile(bundle.slice(0, classEnd + 1) + '\nmodule.exports=' + prefix[1], 'pinned-metadata.cjs');
} catch (error) {
  throw new Error(`could not load pinned metadata class: ${error.name}: ${error.message}`);
}
const Meta = metadataModule.exports;
const rules = yaml.match(/tags: \|\s*\n((?: +type=[^\n]+\n)+)/)[1].trim().split(/\n\s*/);
const flavor = yaml.match(/\blatest=(auto|false|true)/)?.[0];
const sha = 'a'.repeat(40);
function tags(event, ref) {
  const conditions = new Map([
    ["startsWith(github.ref, 'refs/tags/v')", ref.toLowerCase().startsWith('refs/tags/v')],
    ["github.event_name == 'workflow_dispatch'", event === 'workflow_dispatch'],
    ["github.event_name == 'workflow_dispatch' || github.ref == 'refs/heads/master'", event === 'workflow_dispatch' || ref === 'refs/heads/master'],
  ]);
  const inputs = rules.map(rule => rule.replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, expr) => {
    assert.ok(conditions.has(expr), `unexpected expression ${expr}`);
    return String(conditions.get(expr));
  }));
  const meta = new Meta({images:['example.invalid/demo'], tags:inputs, flavor:flavor ? [flavor] : []},
    {eventName:event, ref, sha}, {default_branch:'master'});
  return Array.from(meta.getTags(true));
}

test('master push and branch dispatch publish only the full SHA tag', () => {
  assert.deepEqual(tags('push','refs/heads/master'), [`sha-${sha}`]);
  assert.deepEqual(tags('workflow_dispatch','refs/heads/recovery'), [`sha-${sha}`]);
});
test('v-tag push and dispatch retain latest', () => {
  assert.ok(tags('push','refs/tags/v1.2.3').includes('latest'));
  assert.ok(tags('workflow_dispatch','refs/tags/v1.2.3').includes('latest'));
});
test('dispatch on unprefixed semver tag cannot move latest', () => {
  const actual = tags('workflow_dispatch','refs/tags/1.2.3');
  assert.ok(!actual.includes('latest'), `unexpected latest in ${JSON.stringify(actual)}`);
});
