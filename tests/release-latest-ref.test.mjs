import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import test from 'node:test';

// Run from the repo root. Set RELEASE_REV to replay a historical revision.
// Only tag calculation runs: the action's GitHub/runner entrypoint is excluded.
const workflow = '.github/workflows/release.yml';
const yaml = process.env.RELEASE_REV
  ? execFileSync('git', ['show', `${process.env.RELEASE_REV}:${workflow}`], { encoding: 'utf8' })
  : readFileSync(workflow, 'utf8');
const [, pin, inputs] = yaml.match(/uses: docker\/metadata-action@([a-f0-9]{40})[^\n]*\n        with:\r?\n((?: {10,}[^\n]+\n)+)/) ?? [];
assert.ok(pin, 'expected the pinned metadata action and its inputs');
const response = await fetch(`https://raw.githubusercontent.com/docker/metadata-action/${pin}/dist/index.cjs`, {
  signal: AbortSignal.timeout(15_000),
});
assert.equal(response.status, 200);
const bytes = Buffer.from(await response.arrayBuffer());
assert.equal(createHash('sha256').update(bytes).digest('hex'),
  '91b260f14a7be217e6b9145845f957ba35278448b8333bb6c82348dfe0e35694',
  'review the bundle and refresh its digest when upgrading the metadata action');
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
const rules = inputs.match(/tags: \|\s*\n((?: +type=[^\n]+\n)+)/)[1].trim().split(/\r?\n\s*/).map(rule => rule.trim());
const flavor = inputs.match(/^ {10}flavor: *(\S+)[ \t\r]*$/m)?.[1];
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
  assert.deepEqual(tags('push','refs/tags/v1.2.3').sort(), ['1.2', '1.2.3', 'latest']);
  assert.deepEqual(tags('workflow_dispatch','refs/tags/v1.2.3').sort(), ['1.2', '1.2.3', 'latest', `sha-${sha}`]);
});
test('dispatch on unprefixed semver tag cannot move latest', () => {
  const actual = tags('workflow_dispatch','refs/tags/1.2.3');
  assert.ok(!actual.includes('latest'), `unexpected latest in ${JSON.stringify(actual)}`);
  assert.deepEqual(actual.sort(), ['1.2', '1.2.3', `sha-${sha}`]);
});
