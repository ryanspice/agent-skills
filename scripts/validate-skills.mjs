import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { auditPublicPaths, hasPersonalPath, publicTextPaths } from './audit-public-paths.mjs';

const repoRoot = process.cwd();
const skillsRoot = path.join(repoRoot, 'skills');
const manifestPath = 'skills/provenance.json';
const allowedOrigins = new Set(['original', 'modified', 'unknown']);
const legacyBucketPath = ['skills', 'aiwiki-generated'].join('/');
const expectedOwnedSourceRoot = '04_skills/agent-skills/skills/';
const blockedPathPatterns = [
  /S:[\\/]+OneDrive[\\/]+Obsidan/i,
  /B:[\\/]+Dev/i,
  /B:[\\/]+Search/i,
  /B:[\\/]+Temp[\\/]+@Browser/i,
  /B:[\\/]+AI-Wiki/i,
  /C:[\\/]+Users[\\/]+/i,
  new RegExp(['SPICE', 'PC', '2023'].join('-'), 'i')
];

function fail(message) {
  errors.push(message);
}

function toRepoPath(filePath) {
  return path.relative(repoRoot, filePath).replaceAll(path.sep, '/');
}

function walkFiles(root, files) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) walkFiles(file, files);
    else if (entry.isFile()) files.set(toRepoPath(file), file);
    else fail(`${toRepoPath(file)}: expected a regular file or directory`);
  }
}

function parseFrontmatter(text, repoPath) {
  if (!text.startsWith('---\n') && !text.startsWith('---\r\n')) {
    fail(`${repoPath}: missing YAML frontmatter`);
    return new Map();
  }

  const normalized = text.replaceAll('\r\n', '\n');
  const end = normalized.indexOf('\n---', 4);
  if (end === -1) {
    fail(`${repoPath}: malformed YAML frontmatter`);
    return new Map();
  }

  const fields = new Map();
  const frontmatter = normalized.slice(4, end).split('\n');
  let inMetadata = false;
  for (const line of frontmatter) {
    if (/^metadata:\s*$/.test(line)) {
      inMetadata = true;
      continue;
    }
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (match) {
      inMetadata = false;
      const [, key, rawValue] = match;
      fields.set(key, rawValue.trim().replace(/^"(.*)"$/, '$1'));
      continue;
    }
    const nested = inMetadata && /^\s{2}(provenance_[A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (nested && !fields.has(nested[1])) {
      fields.set(nested[1], nested[2].trim().replace(/^"(.*)"$/, '$1'));
    }
  }

  return fields;
}

function validateNoBlockedRoots(repoPath, text) {
  for (const pattern of blockedPathPatterns) {
    if (pattern.test(text)) {
      fail(`${repoPath}: contains a local absolute root that should be placeholder-normalized`);
    }
  }
}

const errors = [];

// Only paths discovered on disk can be read. Manifest entries are untrusted input.
const files = new Map();
if (lstatSync(skillsRoot, { throwIfNoEntry: false })?.isDirectory()) walkFiles(skillsRoot, files);
const manifestBytes = files.has(manifestPath) ? readFileSync(files.get(manifestPath)) : null;
if (!manifestBytes) fail('skills/provenance.json is missing');
let manifest = {};
try {
  manifest = JSON.parse(manifestBytes?.toString('utf8') ?? '{}') ?? {};
} catch {
  fail('skills/provenance.json: invalid JSON');
}

if (manifest.schema_version !== '1.2.0') {
  fail('skills/provenance.json: expected schema_version 1.2.0');
}

if (!Array.isArray(manifest.skills)) {
  fail('skills/provenance.json: expected skills array');
}

const manifestByPath = new Map();
for (const skill of Array.isArray(manifest.skills) ? manifest.skills : []) {
  if (typeof skill?.path !== 'string' || !skill.path) {
    fail('skills/provenance.json: skill entry missing path');
    continue;
  }
  if (manifestByPath.has(skill.path)) {
    fail(`skills/provenance.json: duplicate path ${skill.path}`);
  }
  manifestByPath.set(skill.path, skill);

  if (!allowedOrigins.has(skill.origin)) {
    fail(`${skill.path}: invalid manifest origin ${skill.origin}`);
  }
  if (!skill.source_path) {
    fail(`${skill.path}: manifest missing source_path`);
  }
  if (!skill.note) {
    fail(`${skill.path}: manifest missing note`);
  }
  if (!skill.credit) {
    fail(`${skill.path}: manifest missing credit`);
  }
  if (skill.origin === 'modified' && !skill.upstream) {
    fail(`${skill.path}: modified skills must identify upstream/source reference`);
  }
}

const skillFiles = new Set([...files.keys()].filter((name) =>
  name.endsWith('/SKILL.md') || name.endsWith('.SKILL.md')));
const ingestedSkillFiles = [...manifestByPath.keys()];

for (const skillPath of skillFiles) {
  if (!manifestByPath.has(skillPath)) fail(`${skillPath}: skill document missing from provenance manifest`);
}

if (ingestedSkillFiles.length < 50) {
  fail(`expected at least 50 AI Wiki-ingested skill files, found ${ingestedSkillFiles.length}`);
}

if (![...manifestByPath.values()].some((skill) => skill.origin === 'modified')) {
  fail('expected at least one modified skill in the provenance index');
}

function validateSkill(repoPath, text, skill) {
  const fields = parseFrontmatter(text, repoPath);
  if (!fields.get('name') && !fields.get('title')) {
    fail(`${repoPath}: frontmatter must include name or title`);
  }
  if (fields.get('provenance_origin') !== skill.origin) {
    fail(`${repoPath}: provenance_origin does not match manifest`);
  }
  if (fields.get('provenance_source_path') !== skill.source_path) {
    fail(`${repoPath}: provenance_source_path does not match manifest`);
  }
  if (!fields.get('provenance_note')) {
    fail(`${repoPath}: missing provenance_note`);
  }
  if (fields.get('provenance_credit') !== skill.credit) {
    fail(`${repoPath}: provenance_credit does not match manifest`);
  }
  if (skill.origin === 'modified' && !fields.get('provenance_upstream')) {
    fail(`${repoPath}: modified skill missing provenance_upstream`);
  }
}

for (const skillPath of ingestedSkillFiles) {
  if (!skillPath.startsWith('skills/')) {
    fail(`${skillPath}: provenance manifest entries must live under skills/`);
  }
  if (skillPath.startsWith(`${legacyBucketPath}/`)) {
    fail(`${skillPath}: ingested skills should live directly under skills/, not ${legacyBucketPath}/`);
  }
  if (!skillFiles.has(skillPath)) {
    fail(`${skillPath}: listed in manifest but SKILL.md was not found`);
  }
}

const sources = new Map();
if (!Array.isArray(manifest.source_files)) {
  fail('skills/provenance.json: expected source_files array');
} else {
  for (const sourceFile of manifest.source_files) {
    if (typeof sourceFile?.path !== 'string' || !sourceFile.path) {
      fail('skills/provenance.json: source file entry missing path');
      continue;
    }
    if (sources.has(sourceFile.path)) fail(`${sourceFile.path}: duplicate source_files path`);
    sources.set(sourceFile.path, sourceFile);
    if (!sourceFile.path.startsWith('skills/')) {
      fail(`${sourceFile.path}: source file manifest entries must live under skills/`);
    }
    if (sourceFile.path.startsWith(`${legacyBucketPath}/`)) {
      fail(`${sourceFile.path}: source files should live directly under skills/, not ${legacyBucketPath}/`);
    }
    if (typeof sourceFile.source_path !== 'string' || !sourceFile.source_path.startsWith(expectedOwnedSourceRoot)) {
      fail(`${sourceFile.path}: source file missing repo-backed AI Wiki source path`);
    }
    if (!sourceFile.kind) {
      fail(`${sourceFile.path}: source file missing kind`);
    }
    if (!sourceFile.credit) {
      fail(`${sourceFile.path}: source file missing credit`);
    }
    if (!sourceFile.sha256) {
      fail(`${sourceFile.path}: source file missing sha256`);
    }
    if (!files.has(sourceFile.path)) {
      fail(`${sourceFile.path}: listed in source_files but file was not found`);
    }
  }

  for (const name of skillFiles) {
    if (!sources.has(name)) fail(`${name}: missing from source_files`);
  }
  if (manifest.source_file_count !== manifest.source_files.length) {
    fail('skills/provenance.json: source_file_count does not match source_files length');
  }
  if (manifest.skill_document_count !== ingestedSkillFiles.length) {
    fail('skills/provenance.json: skill_document_count does not match AI Wiki-ingested skill count');
  }
}

// Hash, inspect frontmatter and check paths against the same bytes.
const publicPaths = publicTextPaths(repoRoot);
for (const [name, file] of files) {
  const source = sources.get(name);
  const isText = !/\.(png|zip|tar|gz|7z)$/i.test(name);
  if (!source && !isText) continue;
  const bytes = name === manifestPath ? manifestBytes : readFileSync(file);
  if (source && createHash('sha256').update(bytes).digest('hex') !== source.sha256) {
    fail(`${name}: sha256 does not match source_files manifest`);
  }
  if (!isText) continue;
  const text = bytes.toString('utf8');
  validateNoBlockedRoots(name, text);
  if (manifestByPath.has(name)) validateSkill(name, text, manifestByPath.get(name));
  if (publicPaths.has(name) && hasPersonalPath(text)) fail(`${name}: contains a personal absolute path`);
}

const otherPaths = [...publicPaths].filter((name) => !name.startsWith('skills/'));
for (const name of auditPublicPaths(repoRoot, otherPaths)) {
  fail(`${name}: contains a personal absolute path outside the skill-only scan`);
}

if (errors.length > 0) {
  console.error(`Skill validation failed with ${errors.length} issue(s):`);
  for (const error of errors) {
    console.error(`- ${error}`);
  }
  process.exit(1);
}

console.log(`Validated ${ingestedSkillFiles.length} AI Wiki-ingested skills with provenance labels.`);
