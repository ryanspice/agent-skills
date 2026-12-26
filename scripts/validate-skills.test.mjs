import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const validator = fileURLToPath(new URL('./validate-skills.mjs', import.meta.url));
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'skill-validation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];
  execFileSync('git', ['init', '--quiet'], { cwd: root, env });
  const write = (name, body) => {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body);
  };
  const skills = [];
  const sources = [];
  for (let i = 0; i < 50; i++) {
    const name = `skills/example-${i}/SKILL.md`;
    const source = `04_skills/agent-skills/${name}`;
    const body = [
      '---', `name: example-${i}`, 'metadata:', '  provenance_origin: modified',
      `  provenance_source_path: ${source}`, '  provenance_note: example',
      '  provenance_credit: example', '  provenance_upstream: example', '---', 'Example.', ''
    ].join(i % 2 ? '\r\n' : '\n');
    write(name, body);
    skills.push({ path: name, origin: 'modified', source_path: source, note: 'example', credit: 'example', upstream: 'example' });
    sources.push({ path: name, source_path: source, kind: 'skill', credit: 'example', sha256: hash(body) });
  }
  const run = () => {
    write('skills/provenance.json', JSON.stringify({
      schema_version: '1.2.0', skill_document_count: skills.length, source_file_count: sources.length,
      skills, source_files: sources
    }));
    return spawnSync(process.execPath, [validator], { cwd: root, env, encoding: 'utf8' });
  };
  return { run, write, skills, sources };
}

test('validate original bytes for LF and CRLF documents and reject stale hashes', (t) => {
  const { run, sources } = fixture(t);
  const valid = run();
  assert.equal(valid.status, 0, valid.stderr);
  sources[1].sha256 = sources[0].sha256;
  const stale = run();
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /example-1\/SKILL\.md: sha256 does not match/);
});

test('report missing, duplicate and outside entries without reading undeclared paths', (t) => {
  const { run, write, skills, sources } = fixture(t);
  sources[1] = sources[0];
  const name = 'skills/../outside.SKILL.md';
  write('outside.SKILL.md', 'This file is outside the skill tree.');
  skills[2].path = name;
  sources[2].path = name;
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /example-0\/SKILL\.md: duplicate source_files path/);
  assert.match(result.stderr, /example-1\/SKILL\.md: missing from source_files/);
  assert.match(result.stderr, /outside\.SKILL\.md: listed in source_files but file was not found/);
  assert.match(result.stderr, /outside\.SKILL\.md: listed in manifest but SKILL\.md was not found/);
  assert.doesNotMatch(result.stderr, /outside\.SKILL\.md: (missing YAML|sha256)/);
});

test('inspect public paths inside and outside skills without logging the value', (t) => {
  const { run, write } = fixture(t);
  const personal = ['', 'home', 'private-example', 'notes'].join('/');
  write('skills/example-1/notes.md', personal);
  write('docs/extra.md', personal);
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /example-1\/notes\.md: contains a personal absolute path/);
  assert.match(result.stderr, /docs\/extra\.md: contains a personal absolute path/);
  assert.ok(!result.stderr.includes(personal));
});
