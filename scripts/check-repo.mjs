#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const REQUIRED_FILES = [
  'README.md',
  'LICENSE',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'CODE_OF_CONDUCT.md',
  'SECURITY.md',
  '.gitignore',
  'package.json',
  'plugin.json',
  '.claude-plugin/plugin.json',
  '.claude-plugin/marketplace.json',
  '.agents/plugins/marketplace.json',
  '.codex-plugin/plugin.json',
  '.cursor-plugin/plugin.json',
  '.cursor-plugin/marketplace.json',
  '.github/workflows/ci.yml',
  'docs/assets/banner-dark.svg',
  'docs/assets/banner-light.svg',
  'schemas/web-scenario.schema.json',
  'schemas/mobile-scenario.schema.json',
  'skills/lean-qa/SKILL.md',
  'skills/lean-qa/presets/web-presets.json',
  'skills/lean-qa/presets/mobile-presets.json',
  'skills/lean-qa/scripts/web_qa_runner.mjs',
  'skills/lean-qa/scripts/mobile_qa_runner.py',
  'skills/lean-qa/scripts/maestro_run.sh',
  'skills/lean-qa/scripts/launch_qa_chrome.sh',
  'skills/lean-qa/templates/web_smoke_scenario.json',
  'skills/lean-qa/templates/mobile_adb_scenario.json',
  'skills/lean-qa/templates/mobile_maestro_flow.yaml',
];

const JSON_FILES = [
  'package.json',
  'plugin.json',
  '.claude-plugin/plugin.json',
  '.claude-plugin/marketplace.json',
  '.agents/plugins/marketplace.json',
  '.codex-plugin/plugin.json',
  '.cursor-plugin/plugin.json',
  '.cursor-plugin/marketplace.json',
  'schemas/web-scenario.schema.json',
  'schemas/mobile-scenario.schema.json',
  'skills/lean-qa/presets/web-presets.json',
  'skills/lean-qa/presets/mobile-presets.json',
  'skills/lean-qa/templates/web_smoke_scenario.json',
  'skills/lean-qa/templates/mobile_adb_scenario.json',
];

const SKIP_DIRS = new Set(['.git', 'node_modules', 'qa-artifacts', '__pycache__']);
const TEXT_EXTS = new Set(['.md', '.json', '.mjs', '.js', '.py', '.sh', '.yml', '.yaml', '.svg', '.txt']);
const PLACEHOLDER_USERS = new Set(['user', 'username', 'you', 'your-user', 'runner', 'example', 'alice', 'bob', 'me']);

const SECRET_RULES = [
  { label: 'openai_like_key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { label: 'github_pat', re: /\bghp_[A-Za-z0-9]{20,}\b/ },
  { label: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/ },
];

const errors = [];

function fail(msg) {
  errors.push(msg);
}

function readJson(relPath) {
  const full = path.join(ROOT, relPath);
  const raw = fs.readFileSync(full, 'utf8');
  return JSON.parse(raw);
}

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

function loadExternalDenylist() {
  const denylistPath = process.env.PRIVATE_DENYLIST_PATH || path.join(ROOT, '.private-denylist');
  if (!fs.existsSync(denylistPath)) return [];
  const raw = fs.readFileSync(denylistPath, 'utf8');
  const lines = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    lines.push(trimmed.toLowerCase());
  }
  return lines;
}

function extractMarkdownLinks(markdown) {
  const stripped = markdown
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/```[\s\S]*?```/g, '');
  const targets = [];
  let idx = 0;
  while (idx < stripped.length) {
    const open = stripped.indexOf('](', idx);
    if (open === -1) break;
    let pos = open + 2;
    let depth = 1;
    while (pos < stripped.length && depth > 0) {
      const ch = stripped[pos];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      pos += 1;
    }
    if (depth === 0) {
      targets.push(stripped.slice(open + 2, pos - 1).trim());
    }
    idx = pos;
  }
  return targets;
}

function validateSvg(relPath) {
  const full = path.join(ROOT, relPath);
  if (!fs.existsSync(full)) return;
  const content = fs.readFileSync(full, 'utf8');
  if (!/<svg\b[^>]*\bviewBox="[^"]+"/.test(content)) {
    fail(`${relPath} is missing a viewBox attribute on <svg>`);
  }
  if (!/<\/svg>\s*$/.test(content)) {
    fail(`${relPath} does not end with a closing </svg> tag`);
  }
  const seenIds = new Set();
  const idRe = /\bid="([^"]+)"/g;
  let match;
  while ((match = idRe.exec(content)) !== null) {
    if (seenIds.has(match[1])) {
      fail(`${relPath} contains duplicate SVG id "${match[1]}"`);
    }
    seenIds.add(match[1]);
  }
}

function validateTemplateAgainstSchema(templateRel, schemaRel, parsedJson) {
  const template = parsedJson.get(templateRel);
  const schema = parsedJson.get(schemaRel);
  if (!template || !schema) return;

  const allowedRoot = new Set(Object.keys(schema.properties || {}));
  for (const key of Object.keys(template)) {
    if (schema.additionalProperties === false && !allowedRoot.has(key)) {
      fail(`${templateRel} has unknown root property "${key}" not in ${schemaRel}`);
    }
  }
  for (const req of schema.required || []) {
    if (!(req in template)) {
      fail(`${templateRel} is missing required root property "${req}"`);
    }
  }
  if (template.preset && schema.properties?.preset?.enum && !schema.properties.preset.enum.includes(template.preset)) {
    fail(`${templateRel} uses invalid preset "${template.preset}"`);
  }
  const stepDef = schema.$defs?.step;
  if (Array.isArray(template.steps) && stepDef) {
    const allowedStep = new Set(Object.keys(stepDef.properties || {}));
    const allowedActions = new Set(stepDef.properties?.action?.enum || []);
    template.steps.forEach((step, idx) => {
      if (!step || typeof step !== 'object') {
        fail(`${templateRel} step ${idx} must be an object`);
        return;
      }
      if (!allowedActions.has(step.action)) {
        fail(`${templateRel} step ${idx} uses unsupported action "${step.action}"`);
      }
      for (const k of Object.keys(step)) {
        if (stepDef.additionalProperties === false && !allowedStep.has(k)) {
          fail(`${templateRel} step ${idx} has unknown property "${k}"`);
        }
      }
    });
  }
}

// 1. Required files
for (const rel of REQUIRED_FILES) {
  if (!fs.existsSync(path.join(ROOT, rel))) {
    fail(`Missing required file: ${rel}`);
  }
}

// 2. Parse JSON files and validate manifests & parity
const parsedJson = new Map();
for (const rel of JSON_FILES) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) continue;
  try {
    parsedJson.set(rel, readJson(rel));
  } catch (err) {
    fail(`Invalid JSON in ${rel}: ${err.message}`);
  }
}

const pkg = parsedJson.get('package.json');
const rootPlugin = parsedJson.get('plugin.json');
const claudePlugin = parsedJson.get('.claude-plugin/plugin.json');
const codexPlugin = parsedJson.get('.codex-plugin/plugin.json');
const cursorPlugin = parsedJson.get('.cursor-plugin/plugin.json');

const expectedVersion = pkg?.version;
const expectedRepo = 'https://github.com/Rivaldi72/lean-qa';

for (const [rel, doc] of [
  ['plugin.json', rootPlugin],
  ['.claude-plugin/plugin.json', claudePlugin],
  ['.codex-plugin/plugin.json', codexPlugin],
  ['.cursor-plugin/plugin.json', cursorPlugin],
]) {
  if (!doc) continue;
  if (doc.version !== expectedVersion) {
    fail(`${rel} version "${doc.version}" does not match package.json version "${expectedVersion}"`);
  }
  if (!doc.description || typeof doc.description !== 'string') {
    fail(`${rel} must include a non-empty description`);
  }
  if (rel !== 'plugin.json' && doc.repository !== expectedRepo) {
    fail(`${rel} repository "${doc.repository}" does not match "${expectedRepo}"`);
  }
}

if (claudePlugin && (!Array.isArray(claudePlugin.skills) || !claudePlugin.skills.includes('./skills/'))) {
  fail('.claude-plugin/plugin.json must declare "skills": ["./skills/"]');
}
for (const rel of ['.codex-plugin/plugin.json', '.cursor-plugin/plugin.json']) {
  const doc = parsedJson.get(rel);
  if (doc && doc.skills !== './skills/') {
    fail(`${rel} must declare "skills": "./skills/" (string)`);
  }
}

for (const mpRel of [
  '.claude-plugin/marketplace.json',
  '.agents/plugins/marketplace.json',
  '.cursor-plugin/marketplace.json',
]) {
  const mp = parsedJson.get(mpRel);
  if (!mp || !Array.isArray(mp.plugins) || mp.plugins.length === 0) {
    fail(`${mpRel} must declare a non-empty plugins array`);
    continue;
  }
  for (const entry of mp.plugins) {
    if (entry.version !== expectedVersion) {
      fail(`${mpRel} plugin "${entry.name}" version "${entry.version}" does not match "${expectedVersion}"`);
    }
    const sourcePath = path.resolve(ROOT, entry.source || '');
    if (!fs.existsSync(sourcePath)) {
      fail(`${mpRel} plugin "${entry.name}" source "${entry.source}" does not exist`);
    }
  }
}

// 3. Validate SKILL.md frontmatter
const skillPath = path.join(ROOT, 'skills/lean-qa/SKILL.md');
if (fs.existsSync(skillPath)) {
  const skillText = fs.readFileSync(skillPath, 'utf8');
  const fmMatch = skillText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) {
    fail('skills/lean-qa/SKILL.md missing YAML frontmatter');
  } else {
    const fm = fmMatch[1];
    if (!/^name:\s*lean-qa\s*$/m.test(fm)) {
      fail('skills/lean-qa/SKILL.md frontmatter must have name: lean-qa');
    }
    if (!/^description:\s*\S+/m.test(fm)) {
      fail('skills/lean-qa/SKILL.md frontmatter must have a non-empty description');
    }
  }
}

// 4. Validate presets, templates, and SVGs
const webPresets = parsedJson.get('skills/lean-qa/presets/web-presets.json');
if (webPresets) {
  for (const key of ['generic', 'laravel-livewire', 'react-next']) {
    const entry = webPresets[key];
    if (!entry || !Array.isArray(entry.loadingSelectors) || !Array.isArray(entry.scrollContainers) || !Array.isArray(entry.inspectAttributes)) {
      fail(`web-presets.json missing required arrays for preset "${key}"`);
    }
  }
}
const mobilePresets = parsedJson.get('skills/lean-qa/presets/mobile-presets.json');
if (mobilePresets) {
  for (const key of ['generic', 'flutter', 'react-native']) {
    const entry = mobilePresets[key];
    if (
      !entry ||
      !Array.isArray(entry.layout_overflow_patterns) ||
      !Array.isArray(entry.framework_error_patterns) ||
      !Array.isArray(entry.http_error_patterns) ||
      !Array.isArray(entry.crash_patterns)
    ) {
      fail(`mobile-presets.json missing required arrays for preset "${key}"`);
    }
  }
}

validateTemplateAgainstSchema('skills/lean-qa/templates/web_smoke_scenario.json', 'schemas/web-scenario.schema.json', parsedJson);
validateTemplateAgainstSchema('skills/lean-qa/templates/mobile_adb_scenario.json', 'schemas/mobile-scenario.schema.json', parsedJson);
validateSvg('docs/assets/banner-dark.svg');
validateSvg('docs/assets/banner-light.svg');

// 5. Generic hygiene, external denylist, links, and typography checks
const externalDenylist = loadExternalDenylist();
const allFiles = walkFiles(ROOT);
const homePathRe = /\/(?:Users|home)\/([A-Za-z0-9._-]+)\//g;

for (const full of allFiles) {
  const rel = path.relative(ROOT, full);
  if (rel === '.private-denylist') continue;
  const ext = path.extname(full);
  if (!TEXT_EXTS.has(ext) && path.basename(full) !== 'LICENSE') continue;

  const content = fs.readFileSync(full, 'utf8');
  const lower = content.toLowerCase();

  // Typography guard (no em dash or en dash)
  if (content.includes('\u2014') || content.includes('\u2013')) {
    fail(`Forbidden em/en dash found in ${rel}`);
  }

  // Personal home directory path check
  homePathRe.lastIndex = 0;
  let hp;
  while ((hp = homePathRe.exec(content)) !== null) {
    if (!PLACEHOLDER_USERS.has(hp[1].toLowerCase())) {
      fail(`Non-placeholder home directory path found in ${rel}: ${hp[0]}`);
    }
  }

  // Generic secret prefix check
  for (const rule of SECRET_RULES) {
    if (rule.re.test(content)) {
      fail(`Secret pattern (${rule.label}) matched in ${rel}`);
    }
  }

  // Optional external denylist (via PRIVATE_DENYLIST_PATH or gitignored .private-denylist)
  for (const term of externalDenylist) {
    if (lower.includes(term)) {
      fail(`External denylist match in ${rel}`);
    }
  }

  // Markdown relative link check
  if (ext === '.md') {
    for (const rawTarget of extractMarkdownLinks(content)) {
      if (!rawTarget || /^(https?:|mailto:|#)/i.test(rawTarget)) continue;
      const target = rawTarget.split('#')[0];
      if (!target) continue;
      const resolved = path.resolve(path.dirname(full), target);
      if (!fs.existsSync(resolved)) {
        fail(`Broken relative link in ${rel}: ${target}`);
      }
    }
  }
}

if (errors.length > 0) {
  for (const err of errors) {
    process.stderr.write(`FAIL: ${err}\n`);
  }
  process.stderr.write(`\n${errors.length} check(s) failed.\n`);
  process.exit(1);
}

process.stdout.write(
  `OK: checked ${allFiles.length} files, ${JSON_FILES.length} JSON files, manifests, schemas, SVGs, links, hygiene, and typography.\n`
);
