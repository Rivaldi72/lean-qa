#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PRESETS_PATH = path.resolve(SCRIPT_DIR, '..', 'presets', 'web-presets.json');
const DEFAULT_CDP_PORT = 9223;
const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_PRESET = 'generic';
const MAX_INSPECT_BYTES = 2000;
const MAX_REPORT_BYTES = 4000;
const SENSITIVE_PARAM_RE = /^(token|access_token|id_token|refresh_token|auth|authorization|code|key|api_key|apikey|secret|client_secret|password|passwd|sig|signature|session|session_id|sid|jwt|bearer)$/i;

function makeTimestampSlug() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');
}

function defaultArtifactDir() {
  return path.join('.', 'qa-artifacts', `${makeTimestampSlug()}-web`);
}

function printHelp() {
  const helpText = [
    'web_qa_runner.mjs - Isolated Playwright batch runner and DOM inspector for lean-qa',
    '',
    'Usage:',
    '  web_qa_runner.mjs --inspect <url> [options]',
    '  web_qa_runner.mjs --scenario <file.json> [options]',
    '',
    'Options:',
    '  --help                       Show this help message and exit 0',
    '  --inspect <url>              Open URL, wait idle, print compact JSON (< 2 KB) of UI elements',
    '  --scenario <file.json>       Execute all scenario steps in one isolated headless run',
    `  --preset <name>              Load preset selectors: generic | laravel-livewire | react-next (default: ${DEFAULT_PRESET})`,
    `  --cdp-port <port>            Clone origin-scoped cookies from CDP Chrome (default: ${DEFAULT_CDP_PORT})`,
    '  --allow-port-9222            Allow connecting to port 9222 (overrides safety guard)',
    '  --allow-all-cookies          Allow unscoped cookie cloning when no http/https origin is known',
    '  --storage-state <auth.json>  Load Playwright storageState JSON instead of CDP cookies',
    '  --base-url <url>             Override baseUrl (fallback: scenario.baseUrl or $QA_BASE_URL)',
    '  --artifact-dir <dir>         Output directory for bundle.json and screenshots (default: ./qa-artifacts/<timestamp>-web)',
    `  --timeout <ms>               Default action and navigation timeout in ms (default: ${DEFAULT_TIMEOUT_MS})`,
  ].join('\n');
  process.stdout.write(`${helpText}\n`);
}

function parseStrictPositiveInt(raw, flagName, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const str = String(raw ?? '');
  if (!/^[0-9]+$/.test(str)) {
    throw new Error(`Invalid ${flagName} value "${str}": expected digits only`);
  }
  const num = Number.parseInt(str, 10);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    throw new Error(`Invalid ${flagName} value "${str}": expected integer between ${min} and ${max}`);
  }
  return num;
}

function parseArgs(argv) {
  const opts = {
    help: false,
    inspect: null,
    scenario: null,
    preset: DEFAULT_PRESET,
    presetExplicit: false,
    cdpPort: DEFAULT_CDP_PORT,
    cdpPortExplicit: false,
    allowPort9222: false,
    allowAllCookies: false,
    storageState: null,
    baseUrl: null,
    artifactDir: null,
    timeout: DEFAULT_TIMEOUT_MS,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--inspect') {
      opts.inspect = argv[++i] ?? '';
    } else if (arg === '--scenario') {
      opts.scenario = argv[++i] ?? '';
    } else if (arg === '--preset') {
      opts.preset = argv[++i] ?? '';
      opts.presetExplicit = true;
    } else if (arg === '--cdp-port') {
      opts.cdpPort = parseStrictPositiveInt(argv[++i], '--cdp-port', 1, 65535);
      opts.cdpPortExplicit = true;
    } else if (arg === '--allow-port-9222') {
      opts.allowPort9222 = true;
    } else if (arg === '--allow-all-cookies') {
      opts.allowAllCookies = true;
    } else if (arg === '--storage-state') {
      opts.storageState = argv[++i] ?? '';
    } else if (arg === '--base-url') {
      opts.baseUrl = argv[++i] ?? '';
    } else if (arg === '--artifact-dir') {
      opts.artifactDir = argv[++i] ?? '';
    } else if (arg === '--timeout') {
      opts.timeout = parseStrictPositiveInt(argv[++i], '--timeout', 1, 600000);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (opts.presetExplicit && !opts.preset) {
    throw new Error('Missing preset name after --preset');
  }
  if (!opts.artifactDir) {
    opts.artifactDir = defaultArtifactDir();
  }
  return opts;
}

function validateHttpUrl(rawUrl, contextLabel = 'URL') {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    throw new Error(`Invalid ${contextLabel}: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported ${contextLabel} scheme "${parsed.protocol}": only http: and https: are allowed`);
  }
  return parsed.toString();
}

function redactUrl(rawUrl) {
  if (!rawUrl) return rawUrl;
  try {
    const parsed = new URL(String(rawUrl));
    let changed = false;
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_PARAM_RE.test(key)) {
        parsed.searchParams.set(key, 'REDACTED');
        changed = true;
      }
    }
    return changed ? parsed.toString() : String(rawUrl);
  } catch {
    return String(rawUrl);
  }
}

function loadWebPreset(presetName, overrides = {}) {
  if (!fs.existsSync(PRESETS_PATH)) {
    throw new Error(`Web preset file missing: ${PRESETS_PATH}`);
  }
  const allPresets = JSON.parse(fs.readFileSync(PRESETS_PATH, 'utf8'));
  const name = presetName || DEFAULT_PRESET;
  const preset = allPresets[name];
  if (!preset) {
    const valid = Object.keys(allPresets).join(', ');
    throw new Error(`Unknown web preset "${name}". Valid presets: ${valid}`);
  }
  return {
    name,
    loadingSelectors: Array.isArray(overrides.loadingSelectors)
      ? overrides.loadingSelectors
      : (preset.loadingSelectors || []),
    scrollContainers: Array.isArray(overrides.scrollContainers)
      ? overrides.scrollContainers
      : (preset.scrollContainers || []),
    inspectAttributes: preset.inspectAttributes || [],
  };
}

function checkPort9222Guard(opts) {
  const allow = opts.allowPort9222 || process.env.ALLOW_PORT_9222 === '1';
  if (opts.cdpPort === 9222 && !allow) {
    throw new Error(
      'Refusing CDP port 9222: daily Chrome remote debugging uses port 9222 and returns HTTP 404 on /json/version. Start isolated QA Chrome with: bash skills/lean-qa/scripts/launch_qa_chrome.sh 9223 (or pass --allow-port-9222 / ALLOW_PORT_9222=1).'
    );
  }
}

function loadPlaywright() {
  const localRequire = createRequire(import.meta.url);
  for (const pkgName of ['playwright-core', 'playwright']) {
    try {
      return localRequire(pkgName);
    } catch {
      // Try next package or directory
    }
  }

  const candidateDirs = [];
  if (process.env.NODE_PATH) {
    for (const entry of process.env.NODE_PATH.split(path.delimiter)) {
      if (entry) candidateDirs.push(entry);
    }
  }

  try {
    const npmRoot = spawnSync('npm', ['root', '-g'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    if (npmRoot.status === 0 && npmRoot.stdout) {
      const rootDir = npmRoot.stdout.trim();
      if (rootDir) candidateDirs.push(rootDir);
    }
  } catch {
    // Ignore missing npm
  }

  candidateDirs.push(
    path.join(os.homedir(), '.local', 'lib', 'node_modules'),
    path.join(os.homedir(), '.npm-global', 'lib', 'node_modules'),
    '/opt/homebrew/lib/node_modules',
    '/usr/local/lib/node_modules'
  );

  const seenDirs = new Set();
  for (const dir of candidateDirs) {
    if (!dir || seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    for (const pkgName of ['playwright-core', 'playwright']) {
      const pkgDir = path.join(dir, pkgName);
      if (fs.existsSync(pkgDir)) {
        try {
          const scopedRequire = createRequire(path.join(dir, '__pw_anchor__.js'));
          return scopedRequire(pkgName);
        } catch {
          // Try next candidate
        }
      }
    }
  }

  throw new Error(
    'Unable to resolve playwright-core or playwright. Install one locally, globally, under $HOME/.local/lib/node_modules, or set NODE_PATH.'
  );
}

function getPlaywrightCacheDirs() {
  const dirs = [];
  if (process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.PLAYWRIGHT_BROWSERS_PATH !== '0') {
    dirs.push(process.env.PLAYWRIGHT_BROWSERS_PATH);
  }
  if (process.platform === 'darwin') {
    dirs.push(path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'));
  } else if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    dirs.push(path.join(localAppData, 'ms-playwright'));
  } else {
    const xdgCache = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
    dirs.push(path.join(xdgCache, 'ms-playwright'));
    const homeCache = path.join(os.homedir(), '.cache', 'ms-playwright');
    if (homeCache !== dirs[dirs.length - 1]) {
      dirs.push(homeCache);
    }
  }
  return dirs;
}

function findInCommandPath(names) {
  const pathEnv = process.env.PATH || '';
  const pathDirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of pathDirs) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) {
        try {
          fs.accessSync(candidate, fs.constants.X_OK);
          return candidate;
        } catch {
          // Not executable
        }
      }
    }
  }
  return null;
}

function scanPlaywrightCache(cacheDir) {
  if (!cacheDir || !fs.existsSync(cacheDir)) return null;
  let entries;
  try {
    entries = fs.readdirSync(cacheDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const chromiumDirs = entries
    .filter((d) => d.isDirectory() && /^chromium-\d+$/.test(d.name))
    .map((d) => ({
      rev: Number.parseInt(d.name.slice('chromium-'.length), 10),
      fullPath: path.join(cacheDir, d.name),
    }))
    .sort((a, b) => b.rev - a.rev);

  for (const entry of chromiumDirs) {
    if (process.platform === 'darwin') {
      const subdirs = fs
        .readdirSync(entry.fullPath, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name.startsWith('chrome-mac'))
        .map((d) => path.join(entry.fullPath, d.name));
      for (const macDir of subdirs) {
        const candidates = [
          path.join(macDir, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
          path.join(macDir, 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        ];
        for (const candidate of candidates) {
          if (fs.existsSync(candidate)) return candidate;
        }
      }
    } else if (process.platform === 'win32') {
      const subdirs = fs
        .readdirSync(entry.fullPath, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name.startsWith('chrome-win'))
        .map((d) => path.join(entry.fullPath, d.name));
      for (const winDir of subdirs) {
        const candidate = path.join(winDir, 'chrome.exe');
        if (fs.existsSync(candidate)) return candidate;
      }
    } else {
      const candidates = [
        path.join(entry.fullPath, 'chrome-linux', 'chrome'),
        path.join(entry.fullPath, 'chrome-linux64', 'chrome'),
      ];
      for (const candidate of candidates) {
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

function findChromiumExecutable(pw) {
  for (const envKey of ['CHROME_BIN', 'PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH']) {
    const envPath = process.env[envKey];
    if (envPath && fs.existsSync(envPath)) {
      return envPath;
    }
  }

  try {
    const pwDefault = pw.chromium.executablePath();
    if (pwDefault && fs.existsSync(pwDefault)) {
      return pwDefault;
    }
  } catch {
    // Fallback to cache and system scans
  }

  for (const cacheDir of getPlaywrightCacheDirs()) {
    const found = scanPlaywrightCache(cacheDir);
    if (found) return found;
  }

  if (process.platform === 'darwin') {
    const macApps = [
      '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ];
    for (const appPath of macApps) {
      if (fs.existsSync(appPath)) return appPath;
    }
  }

  return findInCommandPath(['google-chrome', 'chromium', 'chromium-browser']);
}

function collectCookieOrigins(inspectUrl, baseUrl, scenarioData) {
  const origins = new Set();
  const addOrigin = (rawUrl) => {
    if (!rawUrl) return;
    try {
      const parsed = new URL(String(rawUrl));
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        origins.add(parsed.origin);
      }
    } catch {
      // Invalid URLs are rejected by validateHttpUrl before navigation
    }
  };

  if (inspectUrl) {
    addOrigin(resolveTargetUrl(inspectUrl, baseUrl));
  }
  if (baseUrl) {
    addOrigin(baseUrl);
  }
  if (scenarioData && Array.isArray(scenarioData.steps)) {
    for (const step of scenarioData.steps) {
      if (step && step.action === 'goto' && step.url) {
        addOrigin(resolveTargetUrl(step.url, baseUrl));
      }
    }
  }
  return Array.from(origins);
}

async function probeCdpVersion(port) {
  const hosts = ['127.0.0.1', '[::1]'];
  let saw404 = false;
  for (const host of hosts) {
    const endpoint = `http://${host}:${port}`;
    try {
      const res = await fetch(`${endpoint}/json/version`, {
        signal: AbortSignal.timeout(2000),
      });
      if (res.status === 404) {
        saw404 = true;
        continue;
      }
      if (res.ok) {
        const info = await res.json();
        return {
          endpoint,
          wsUrl: info.webSocketDebuggerUrl || endpoint,
        };
      }
    } catch {
      // Try next host
    }
  }
  if (saw404) {
    throw new Error(
      `CDP port ${port} returned HTTP 404 on /json/version. Start isolated QA Chrome with: bash skills/lean-qa/scripts/launch_qa_chrome.sh 9223.`
    );
  }
  return null;
}

async function cloneCookiesFromCdp(pw, port, origins, allowAllCookies) {
  const cdpInfo = await probeCdpVersion(port);
  if (!cdpInfo) {
    return { reachable: false, cookies: [] };
  }

  if (origins.length === 0 && !allowAllCookies) {
    throw new Error(
      'Refusing unscoped CDP cookie cloning without target http/https origins. Pass --base-url, use absolute goto URLs, or add --allow-all-cookies.'
    );
  }

  let cdpBrowser = null;
  try {
    cdpBrowser = await pw.chromium.connectOverCDP(cdpInfo.wsUrl);
    const collected = [];
    const seen = new Set();
    for (const ctx of cdpBrowser.contexts()) {
      const ctxCookies = origins.length > 0 ? await ctx.cookies(origins) : await ctx.cookies();
      for (const cookie of ctxCookies) {
        const key = `${cookie.name}|${cookie.domain}|${cookie.path}`;
        if (!seen.has(key)) {
          seen.add(key);
          collected.push(cookie);
        }
      }
    }
    return { reachable: true, cookies: collected };
  } finally {
    if (cdpBrowser) {
      try {
        // Disconnects CDP client only; keeps the user's Chrome process alive
        await cdpBrowser.close();
      } catch {
        // Ignore disconnect error
      }
    }
  }
}

function resolveTargetUrl(rawUrl, baseUrl) {
  if (!rawUrl) {
    if (!baseUrl) {
      throw new Error('Missing URL. Pass --base-url, scenario.baseUrl, or QA_BASE_URL.');
    }
    return validateHttpUrl(baseUrl, 'baseUrl');
  }
  const str = String(rawUrl).trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(str)) {
    return validateHttpUrl(str, 'target URL');
  }
  if (!baseUrl) {
    throw new Error(`Relative URL "${str}" requires --base-url, scenario.baseUrl, or QA_BASE_URL.`);
  }
  const validatedBase = validateHttpUrl(baseUrl, 'baseUrl');
  return validateHttpUrl(new URL(str, validatedBase).toString(), 'resolved URL');
}

function createInFlightTracker(page) {
  const active = new Set();
  let lastActivityAt = Date.now();

  const onRequest = (req) => {
    const type = req.resourceType();
    if (type !== 'fetch' && type !== 'xhr') return;
    active.add(req);
    lastActivityAt = Date.now();
  };

  const onDone = (req) => {
    if (active.delete(req)) {
      lastActivityAt = Date.now();
    }
  };

  page.on('request', onRequest);
  page.on('requestfinished', onDone);
  page.on('requestfailed', onDone);

  return {
    pendingCount: () => active.size,
    lastActivityAt: () => lastActivityAt,
    dispose: () => {
      page.off('request', onRequest);
      page.off('requestfinished', onDone);
      page.off('requestfailed', onDone);
      active.clear();
    },
  };
}

async function waitForAppIdle(page, timeoutMs, loadingSelectors = [], tracker = null) {
  try {
    await page.waitForLoadState('domcontentloaded', { timeout: Math.min(timeoutMs, 10000) });
  } catch {
    // Non-fatal
  }

  // Short settle grace so microtask-queued XHR/fetch enters in-flight tracking
  await page.waitForTimeout(150);

  if (tracker) {
    const deadline = Date.now() + Math.min(timeoutMs, 12000);
    while (Date.now() < deadline) {
      const quietMs = Date.now() - tracker.lastActivityAt();
      if (tracker.pendingCount() === 0 && quietMs >= 150) {
        break;
      }
      await page.waitForTimeout(50);
    }
  } else {
    try {
      await page.waitForLoadState('networkidle', { timeout: Math.min(timeoutMs, 4000) });
    } catch {
      // Apps with WebSocket connections may stay active
    }
  }

  if (Array.isArray(loadingSelectors) && loadingSelectors.length > 0) {
    try {
      await page.waitForFunction(
        (selectors) => {
          for (const sel of selectors) {
            let nodes;
            try {
              nodes = document.querySelectorAll(sel);
            } catch {
              continue;
            }
            for (const el of nodes) {
              const style = window.getComputedStyle(el);
              if (style.display !== 'none' && style.visibility !== 'hidden' && el.offsetParent !== null) {
                return false;
              }
            }
          }
          return true;
        },
        loadingSelectors,
        { timeout: Math.min(timeoutMs, 8000) }
      );
    } catch {
      // Non-fatal if a persistent indicator remains on screen
    }
  }
}

function sanitizeFileSlug(name) {
  return String(name || 'shot')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48) || 'shot';
}

async function saveScreenshot(page, artifactDir, name, fullPage = false) {
  fs.mkdirSync(artifactDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const baseName = `${stamp}_${sanitizeFileSlug(name)}`;
  const pngPath = path.join(artifactDir, `${baseName}.png`);
  const webpPath = path.join(artifactDir, `${baseName}.webp`);

  await page.screenshot({ path: pngPath, fullPage: Boolean(fullPage) });

  const conv = spawnSync('cwebp', ['-q', '85', pngPath, '-o', webpPath], { stdio: 'ignore' });
  if (conv.status === 0 && fs.existsSync(webpPath)) {
    try {
      fs.unlinkSync(pngPath);
    } catch {
      // Ignore cleanup error
    }
    return webpPath;
  }
  return pngPath;
}

function truncateText(text, maxLen = 60) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  if (maxLen <= 3) return clean.slice(0, Math.max(0, maxLen));
  return `${clean.slice(0, maxLen - 3)}...`;
}

function fitJsonUnderLimit(payload, maxBytes) {
  const clone = structuredClone(payload);
  let serialized = JSON.stringify(clone);
  if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) {
    return serialized;
  }

  if (clone.elements) {
    const buckets = ['buttons', 'inputs', 'selects', 'links'];
    while (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
      let reduced = false;
      for (const b of buckets) {
        if (Array.isArray(clone.elements[b]) && clone.elements[b].length > 0) {
          clone.elements[b].pop();
          clone.truncated = true;
          reduced = true;
        }
      }
      if (!reduced) break;
      serialized = JSON.stringify(clone);
    }
    if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
      if (clone.title) clone.title = truncateText(clone.title, 40);
      if (clone.finalUrl) clone.finalUrl = truncateText(clone.finalUrl, 80);
      serialized = JSON.stringify(clone);
    }
    if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) {
      return serialized;
    }
    return JSON.stringify({ ok: Boolean(clone.ok), preset: clone.preset, truncated: true });
  }

  if (Array.isArray(clone.steps)) {
    clone.steps = clone.steps.map((s) => ({ i: s.index ?? s.i, a: s.action ?? s.a, ok: s.ok }));
    serialized = JSON.stringify(clone);
    while (Buffer.byteLength(serialized, 'utf8') > maxBytes && clone.steps.length > 0) {
      clone.steps.pop();
      clone.stepsTruncated = true;
      serialized = JSON.stringify(clone);
    }
  }

  if (clone.passiveErrors && Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    for (const key of ['consoleErrors', 'httpErrors', 'pageErrors']) {
      if (Array.isArray(clone.passiveErrors[key])) {
        clone.passiveErrors[key] = clone.passiveErrors[key].map((item) => ({
          ...item,
          ...(item.message ? { message: truncateText(item.message, 80) } : {}),
          ...(item.url ? { url: truncateText(item.url, 80) } : {}),
        }));
        serialized = JSON.stringify(clone);
        while (Buffer.byteLength(serialized, 'utf8') > maxBytes && clone.passiveErrors[key].length > 0) {
          clone.passiveErrors[key].pop();
          clone.passiveErrorsTruncated = true;
          serialized = JSON.stringify(clone);
        }
      }
    }
  }

  if (Array.isArray(clone.warnings) && Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    while (Buffer.byteLength(serialized, 'utf8') > maxBytes && clone.warnings.length > 0) {
      clone.warnings.pop();
      clone.warningsTruncated = true;
      serialized = JSON.stringify(clone);
    }
  }

  if (Array.isArray(clone.failures) && Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    clone.failures = clone.failures.map((f) => ({
      ...f,
      error: truncateText(f.error, 120),
      ...(f.url ? { url: truncateText(f.url, 80) } : {}),
      ...(f.screenshot ? { screenshot: truncateText(f.screenshot, 80) } : {}),
    }));
    serialized = JSON.stringify(clone);
    while (Buffer.byteLength(serialized, 'utf8') > maxBytes && clone.failures.length > 0) {
      clone.failures.pop();
      clone.failuresTruncated = true;
      serialized = JSON.stringify(clone);
    }
  }

  if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    delete clone.name;
    serialized = JSON.stringify(clone);
  }

  if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) {
    return serialized;
  }

  const withPath = JSON.stringify({
    ok: Boolean(clone.ok),
    bundle_path: clone.bundle_path || null,
    truncated: true,
  });
  if (Buffer.byteLength(withPath, 'utf8') <= maxBytes) {
    return withPath;
  }
  return JSON.stringify({ ok: Boolean(clone.ok), truncated: true });
}

function writeBundle(artifactDir, payload) {
  fs.mkdirSync(artifactDir, { recursive: true });
  const bundlePath = path.resolve(artifactDir, 'bundle.json');
  payload.bundle_path = bundlePath;
  fs.writeFileSync(bundlePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return bundlePath;
}

function mergeAllowedStatuses(rootStatuses, stepStatuses) {
  const merged = new Set();
  for (const list of [rootStatuses, stepStatuses]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const num = Number(item);
      if (Number.isInteger(num) && num >= 400 && num <= 599) {
        merged.add(num);
      }
    }
  }
  return merged;
}

async function runInspect(page, url, timeoutMs, preset) {
  const tracker = createInFlightTracker(page);
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await waitForAppIdle(page, timeoutMs, preset.loadingSelectors, tracker);
  } finally {
    tracker.dispose();
  }

  const info = await page.evaluate((inspectAttrs) => {
    const isVisible = (el) => {
      if (!el) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const clean = (s, max = 60) => {
      const txt = String(s || '').replace(/\s+/g, ' ').trim();
      return txt.length <= max ? txt : `${txt.slice(0, max - 3)}...`;
    };

    const pickAttrs = (el) => {
      const found = {};
      for (const attr of inspectAttrs) {
        const val = el.getAttribute(attr);
        if (val) {
          found[attr] = clean(val, 36);
        }
      }
      return found;
    };

    const doc = document.documentElement;
    const overflow = doc.scrollWidth > doc.clientWidth + 1;
    const hasPasswordInput = Array.from(document.querySelectorAll('input[type="password"]')).some(isVisible);

    const buttons = [];
    const inputs = [];
    const selects = [];
    const links = [];

    for (const el of document.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"]')) {
      if (!isVisible(el)) continue;
      const text = clean(el.innerText || el.value || el.getAttribute('aria-label') || '', 40);
      const attrs = pickAttrs(el);
      if (!text && Object.keys(attrs).length === 0) continue;
      if (Object.keys(attrs).length > 0) {
        const entry = { ...(text ? { text } : {}), ...attrs };
        buttons.push(entry);
      } else {
        buttons.push(text);
      }
      if (buttons.length >= 20) break;
    }

    for (const el of document.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]), textarea')) {
      if (!isVisible(el)) continue;
      const label = clean(
        el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.name || el.id || el.type || 'input'
      );
      inputs.push({ name: el.name || el.id || '', type: el.type || el.tagName.toLowerCase(), label, ...pickAttrs(el) });
      if (inputs.length >= 10) break;
    }

    for (const el of document.querySelectorAll('select')) {
      if (!isVisible(el)) continue;
      const label = clean(el.getAttribute('aria-label') || el.name || el.id || 'select');
      selects.push({ name: el.name || el.id || '', label, options: el.options.length, ...pickAttrs(el) });
      if (selects.length >= 8) break;
    }

    for (const el of document.querySelectorAll('a[href]')) {
      if (!isVisible(el)) continue;
      const text = clean(el.innerText || el.getAttribute('aria-label') || '');
      if (!text) continue;
      links.push({ text, href: clean(el.getAttribute('href') || '', 60) });
      if (links.length >= 10) break;
    }

    return {
      finalUrl: window.location.href,
      hasPasswordInput,
      title: clean(document.title, 80),
      horizontalOverflow: {
        overflow,
        scrollWidth: doc.scrollWidth,
        clientWidth: doc.clientWidth,
      },
      elements: { buttons, inputs, selects, links },
    };
  }, preset.inspectAttributes);

  const safeUrl = redactUrl(info.finalUrl);
  const redirectedToLogin =
    /\/login\b|\/auth\/|\/sso\b/i.test(safeUrl) || info.hasPasswordInput;

  const output = {
    ok: true,
    preset: preset.name,
    finalUrl: safeUrl,
    redirectedToLogin,
    title: info.title,
    horizontalOverflow: info.horizontalOverflow,
    elements: info.elements,
  };

  process.stdout.write(`${fitJsonUnderLimit(output, MAX_INSPECT_BYTES)}\n`);
}

async function resolveLocator(page, step) {
  if (step.selector) {
    return page.locator(step.selector).first();
  }
  if (step.text !== undefined) {
    return page.getByText(String(step.text), { exact: Boolean(step.exact) }).first();
  }
  throw new Error(`Step "${step.action}" requires "selector" or "text"`);
}

async function executeStep(page, step, ctx) {
  const timeout = step.timeoutMs || ctx.defaultTimeout;
  const action = step.action;

  switch (action) {
    case 'goto': {
      const target = resolveTargetUrl(step.url, ctx.baseUrl);
      await page.goto(target, { waitUntil: 'domcontentloaded', timeout });
      if (step.waitIdle !== false) {
        await waitForAppIdle(page, timeout, ctx.preset.loadingSelectors, ctx.tracker);
      }
      return { url: redactUrl(page.url()) };
    }
    case 'wait_idle': {
      await waitForAppIdle(page, timeout, ctx.preset.loadingSelectors, ctx.tracker);
      return {};
    }
    case 'click': {
      const loc = await resolveLocator(page, step);
      await loc.waitFor({ state: 'visible', timeout });
      await loc.click({ timeout });
      return {};
    }
    case 'fill': {
      if (!step.selector) throw new Error('Step "fill" requires "selector"');
      const loc = page.locator(step.selector).first();
      await loc.waitFor({ state: 'visible', timeout });
      await loc.fill(String(step.value ?? ''), { timeout });
      return {};
    }
    case 'select': {
      if (!step.selector) throw new Error('Step "select" requires "selector"');
      const loc = page.locator(step.selector).first();
      await loc.waitFor({ state: 'visible', timeout });
      if (step.value !== undefined) {
        await loc.selectOption({ value: String(step.value) }, { timeout });
      } else if (step.label !== undefined) {
        await loc.selectOption({ label: String(step.label) }, { timeout });
      } else {
        throw new Error('Step "select" requires "value" or "label"');
      }
      return {};
    }
    case 'press': {
      if (!step.key) throw new Error('Step "press" requires "key"');
      if (step.selector) {
        const loc = page.locator(step.selector).first();
        await loc.waitFor({ state: 'visible', timeout });
        await loc.press(String(step.key), { timeout });
      } else {
        await page.keyboard.press(String(step.key));
      }
      return {};
    }
    case 'wait_for': {
      const allowedStates = new Set(['visible', 'hidden', 'attached', 'detached']);
      const state = step.state ? String(step.state) : 'visible';
      if (!allowedStates.has(state)) {
        throw new Error(`Invalid wait_for state "${state}"`);
      }
      const loc = await resolveLocator(page, step);
      await loc.waitFor({ state, timeout });
      return {};
    }
    case 'assert_text': {
      if (step.text === undefined) throw new Error('Step "assert_text" requires "text"');
      const expected = String(step.text);
      const scope = step.selector ? page.locator(step.selector).first() : page.locator('body');
      await scope.waitFor({ state: 'visible', timeout });
      const actual = await scope.innerText({ timeout });
      const ignoreCase = Boolean(step.ignoreCase);
      const matched = ignoreCase
        ? actual.toLowerCase().includes(expected.toLowerCase())
        : actual.includes(expected);
      if (!matched) {
        throw new Error(`Expected text "${expected}" not found${ignoreCase ? ' (ignoreCase)' : ''}`);
      }
      return {};
    }
    case 'assert_absent': {
      if (step.text === undefined) throw new Error('Step "assert_absent" requires "text"');
      const forbidden = String(step.text);
      const scope = step.selector ? page.locator(step.selector).first() : page.locator('body');
      const count = await scope.count();
      if (count > 0) {
        const actual = await scope.innerText({ timeout });
        const ignoreCase = Boolean(step.ignoreCase);
        const matched = ignoreCase
          ? actual.toLowerCase().includes(forbidden.toLowerCase())
          : actual.includes(forbidden);
        if (matched) {
          throw new Error(`Unexpected text "${forbidden}" is present${ignoreCase ? ' (ignoreCase)' : ''}`);
        }
      }
      return {};
    }
    case 'assert_visible': {
      if (!step.selector) throw new Error('Step "assert_visible" requires "selector"');
      const loc = page.locator(step.selector).first();
      await loc.waitFor({ state: 'visible', timeout });
      return {};
    }
    case 'assert_canvas_non_empty': {
      if (!step.selector) throw new Error('Step "assert_canvas_non_empty" requires "selector"');
      const loc = page.locator(step.selector).first();
      await loc.waitFor({ state: 'visible', timeout });
      const check = await loc.evaluate((el) => {
        if (!el || el.tagName.toLowerCase() !== 'canvas') {
          return { ok: false, reason: 'Target element is not a <canvas>' };
        }
        const rect = el.getBoundingClientRect();
        if (el.width <= 0 || el.height <= 0 || rect.width <= 0 || rect.height <= 0) {
          return {
            ok: false,
            reason: `Canvas has zero dimensions (attr=${el.width}x${el.height}, box=${Math.round(rect.width)}x${Math.round(rect.height)})`,
          };
        }
        const isSecurityError = (err) => {
          const name = err && err.name ? String(err.name) : '';
          const msg = err && err.message ? String(err.message) : String(err || '');
          return name === 'SecurityError' || /tainted|security/i.test(msg);
        };
        const ctx2d = el.getContext('2d');
        if (ctx2d) {
          let data;
          try {
            data = ctx2d.getImageData(0, 0, el.width, el.height).data;
          } catch (err) {
            if (isSecurityError(err)) {
              return {
                ok: true,
                tainted: true,
                warning: 'cross_origin_tainted_canvas_pixel_read_blocked',
                width: el.width,
                height: el.height,
              };
            }
            return {
              ok: false,
              reason: `Canvas pixel read failed: ${err && err.message ? err.message : String(err)}`,
            };
          }
          let hasNonTransparent = false;
          for (let i = 3; i < data.length; i += 4) {
            if (data[i] > 0) {
              hasNonTransparent = true;
              break;
            }
          }
          if (!hasNonTransparent) {
            return {
              ok: false,
              reason: `Canvas buffer is completely blank (${el.width}x${el.height}, 0 non-transparent pixels)`,
            };
          }
          return { ok: true, width: el.width, height: el.height };
        }
        const emptyCanvas = document.createElement('canvas');
        emptyCanvas.width = el.width;
        emptyCanvas.height = el.height;
        try {
          if (el.toDataURL() === emptyCanvas.toDataURL()) {
            return { ok: false, reason: `Canvas data URL matches blank canvas (${el.width}x${el.height})` };
          }
        } catch (err) {
          if (isSecurityError(err)) {
            return {
              ok: true,
              tainted: true,
              warning: 'cross_origin_tainted_canvas_pixel_read_blocked',
              width: el.width,
              height: el.height,
            };
          }
          return {
            ok: false,
            reason: `Canvas toDataURL failed: ${err && err.message ? err.message : String(err)}`,
          };
        }
        return { ok: true, width: el.width, height: el.height };
      });
      if (!check.ok) {
        throw new Error(`Canvas "${step.selector}" failed non-empty check: ${check.reason}`);
      }
      if (check.tainted && step.failOnTainted === true) {
        throw new Error(
          `Canvas "${step.selector}" failed strict non-empty check: ${check.warning} (${check.width}x${check.height})`
        );
      }
      if (check.warning) {
        return { warning: check.warning, width: check.width, height: check.height };
      }
      return { width: check.width, height: check.height };
    }
    case 'assert_no_overflow': {
      const includeScrollable = Boolean(step.includeScrollable);
      const targetSelector = step.selector || null;
      const scrollContainers = ctx.preset.scrollContainers || [];
      const result = await page.evaluate(
        ({ includeScrollable: inc, targetSelector: sel, scrollContainers: defaults }) => {
          const issues = [];
          const doc = document.documentElement;
          if (!sel && doc.scrollWidth > doc.clientWidth + 1) {
            issues.push({ target: 'documentElement', scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth });
          }
          const queryList = sel ? [sel] : defaults;
          for (const q of queryList) {
            let nodes;
            try {
              nodes = document.querySelectorAll(q);
            } catch {
              continue;
            }
            nodes.forEach((el, idx) => {
              const style = window.getComputedStyle(el);
              if (style.display === 'none' || style.visibility === 'hidden') return;
              const isScrollable = style.overflowX === 'auto' || style.overflowX === 'scroll';
              if (isScrollable && !inc) return;
              if (el.scrollWidth > el.clientWidth + 1) {
                issues.push({
                  target: `${q}[${idx}]`,
                  scrollWidth: el.scrollWidth,
                  clientWidth: el.clientWidth,
                });
              }
            });
          }
          return issues;
        },
        { includeScrollable, targetSelector, scrollContainers }
      );
      if (result.length > 0) {
        throw new Error(`Horizontal overflow detected: ${JSON.stringify(result)}`);
      }
      return {};
    }
    case 'assert_no_broken_images': {
      const targetSelector = step.selector || null;
      const waitBudgetMs = Math.min(timeout, 2500);
      const result = await page.evaluate(async ({ sel, maxWaitMs }) => {
        let root = document;
        if (sel) {
          root = document.querySelector(sel);
          if (!root) {
            return { containerMissing: true, broken: [] };
          }
        }
        const visibleImgs = [];
        for (const img of root.querySelectorAll('img')) {
          const style = window.getComputedStyle(img);
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
          visibleImgs.push(img);
        }
        const pending = visibleImgs.filter((img) => !img.complete && img.loading !== 'lazy');
        if (pending.length > 0) {
          await Promise.race([
            Promise.all(
              pending.map(
                (img) =>
                  new Promise((resolve) => {
                    img.addEventListener('load', resolve, { once: true });
                    img.addEventListener('error', resolve, { once: true });
                  })
              )
            ),
            new Promise((resolve) => setTimeout(resolve, maxWaitMs)),
          ]);
        }
        const list = [];
        for (const img of visibleImgs) {
          if (img.complete && img.naturalWidth === 0) {
            list.push(img.getAttribute('src') || img.alt || 'img');
          }
        }
        return { containerMissing: false, broken: list };
      }, { sel: targetSelector, maxWaitMs: waitBudgetMs });
      if (result.containerMissing) {
        throw new Error(`Container selector "${targetSelector}" not found for assert_no_broken_images`);
      }
      if (result.broken.length > 0) {
        throw new Error(`Broken images detected (${result.broken.length}): ${result.broken.slice(0, 5).join(', ')}`);
      }
      return {};
    }
    case 'checkpoint': {
      const shotPath = await saveScreenshot(page, ctx.artifactDir, step.name || 'checkpoint', step.fullPage);
      return { screenshot: shotPath };
    }
    default:
      throw new Error(`Unsupported step action: "${action}"`);
  }
}

async function runScenario(page, scenario, opts, preset) {
  const steps = Array.isArray(scenario.steps) ? scenario.steps : [];
  if (steps.length === 0) {
    throw new Error('Scenario JSON has no steps');
  }

  const rawBaseUrl = opts.baseUrl || scenario.baseUrl || process.env.QA_BASE_URL || '';
  const baseUrl = rawBaseUrl ? validateHttpUrl(rawBaseUrl, 'baseUrl') : '';
  if (scenario.viewport && scenario.viewport.width && scenario.viewport.height) {
    await page.setViewportSize({ width: scenario.viewport.width, height: scenario.viewport.height });
  }

  const rootAllowedStatuses = Array.isArray(scenario.allowedHttpStatuses) ? scenario.allowedHttpStatuses : [];
  const consoleErrors = [];
  const consoleSeen = new Set();
  const pageErrors = [];
  const pageSeen = new Set();
  const httpErrors = [];
  const httpSeen = new Set();
  const warnings = [];
  let hasPassive5xx = false;

  let activeStepIndex = 0;
  let activeStepAllowed = mergeAllowedStatuses(rootAllowedStatuses, []);
  const requestMeta = new WeakMap();

  page.on('request', (req) => {
    // Bind each request to the step that initiated it so delayed responses never leak across steps
    requestMeta.set(req, {
      stepIndex: activeStepIndex,
      allowedStatuses: new Set(activeStepAllowed),
    });
  });

  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = truncateText(msg.text(), 140);
    if (!consoleSeen.has(text)) {
      consoleSeen.add(text);
      consoleErrors.push({ step: activeStepIndex, message: text });
    }
  });

  page.on('pageerror', (err) => {
    const text = truncateText(err?.message || String(err), 140);
    if (!pageSeen.has(text)) {
      pageSeen.add(text);
      pageErrors.push({ step: activeStepIndex, message: text });
    }
  });

  page.on('response', (res) => {
    const status = res.status();
    if (status < 400) return;
    const originMeta = requestMeta.get(res.request());
    const allowed = originMeta ? originMeta.allowedStatuses : mergeAllowedStatuses(rootAllowedStatuses, []);
    const ownerStep = originMeta ? originMeta.stepIndex : activeStepIndex;
    if (allowed.has(status)) return;
    const url = truncateText(redactUrl(res.url()), 100);
    const key = `${ownerStep}|${status}|${url}`;
    if (!httpSeen.has(key)) {
      httpSeen.add(key);
      httpErrors.push({ step: ownerStep, status, url });
    }
    if (status >= 500) {
      hasPassive5xx = true;
    }
  });

  const tracker = createInFlightTracker(page);
  const startedAt = Date.now();
  const stepResults = [];
  const failures = [];
  let passed = 0;
  let failed = 0;

  try {
    for (let idx = 0; idx < steps.length; idx += 1) {
      const step = steps[idx];
      activeStepIndex = idx;
      activeStepAllowed = mergeAllowedStatuses(rootAllowedStatuses, step.allowedHttpStatuses);

      const stepStart = Date.now();
      try {
        const meta = await executeStep(page, step, {
          baseUrl,
          defaultTimeout: opts.timeout,
          artifactDir: opts.artifactDir,
          preset,
          tracker,
        });
        passed += 1;
        const entry = {
          index: idx,
          action: step.action,
          ok: true,
          ms: Date.now() - stepStart,
          ...(meta.screenshot ? { screenshot: meta.screenshot } : {}),
          ...(meta.warning ? { warning: meta.warning } : {}),
        };
        if (meta.warning) {
          warnings.push({
            step: idx,
            action: step.action,
            warning: meta.warning,
            ...(meta.width !== undefined ? { width: meta.width, height: meta.height } : {}),
          });
        }
        stepResults.push(entry);
      } catch (err) {
        failed += 1;
        let screenshot = null;
        try {
          screenshot = await saveScreenshot(page, opts.artifactDir, `fail_step_${idx}_${step.action}`, false);
        } catch {
          // Ignore screenshot failure if page crashed
        }
        const message = truncateText(err?.message || String(err), 200);
        stepResults.push({
          index: idx,
          action: step.action,
          ok: false,
          ms: Date.now() - stepStart,
        });
        failures.push({
          index: idx,
          action: step.action,
          url: redactUrl(page.url()),
          error: message,
          ...(screenshot ? { screenshot } : {}),
        });
      }
    }
  } finally {
    tracker.dispose();
  }

  const ok = failed === 0 && !hasPassive5xx && pageErrors.length === 0;
  const report = {
    ok,
    preset: preset.name,
    ...(scenario.name ? { name: scenario.name } : {}),
    bundle_path: path.resolve(opts.artifactDir, 'bundle.json'),
    totalSteps: steps.length,
    passed,
    failed,
    durationMs: Date.now() - startedAt,
    passiveErrors: {
      consoleErrors,
      pageErrors,
      httpErrors,
    },
    ...(warnings.length > 0 ? { warnings } : {}),
    steps: stepResults,
    failures,
  };

  writeBundle(opts.artifactDir, report);
  process.stdout.write(`${fitJsonUnderLimit(report, MAX_REPORT_BYTES)}\n`);
  return ok ? 0 : 1;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  // Enforce port 9222 safety guard before loading Playwright or opening sockets
  checkPort9222Guard(opts);

  if (!opts.inspect && !opts.scenario) {
    throw new Error('Must specify either --inspect <url> or --scenario <file.json> (or --help)');
  }
  if (opts.inspect && opts.scenario) {
    throw new Error('Cannot combine --inspect and --scenario in the same invocation');
  }

  let scenarioData = null;
  let presetName = opts.preset;
  let presetOverrides = {};
  if (opts.scenario) {
    scenarioData = JSON.parse(fs.readFileSync(opts.scenario, 'utf8'));
    if (!opts.presetExplicit && scenarioData.preset) {
      presetName = scenarioData.preset;
    }
    presetOverrides = {
      loadingSelectors: scenarioData.loadingSelectors,
      scrollContainers: scenarioData.scrollContainers,
    };
  }
  const preset = loadWebPreset(presetName, presetOverrides);

  const rawBase = opts.baseUrl || (scenarioData && scenarioData.baseUrl) || process.env.QA_BASE_URL || '';
  const validatedBase = rawBase ? validateHttpUrl(rawBase, 'baseUrl') : '';
  const inspectTarget = opts.inspect ? resolveTargetUrl(opts.inspect, validatedBase) : null;
  const cookieOrigins = collectCookieOrigins(inspectTarget, validatedBase, scenarioData);

  const pw = loadPlaywright();
  const executablePath = findChromiumExecutable(pw);
  if (!executablePath) {
    throw new Error(
      'Chromium executable not found. Set CHROME_BIN or PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, or install Playwright Chromium.'
    );
  }

  let clonedCookies = [];
  if (!opts.storageState) {
    const cdpResult = await cloneCookiesFromCdp(pw, opts.cdpPort, cookieOrigins, opts.allowAllCookies);
    if (!cdpResult.reachable && opts.cdpPortExplicit) {
      throw new Error(`CDP endpoint not reachable on port ${opts.cdpPort} (127.0.0.1 or [::1])`);
    }
    clonedCookies = cdpResult.cookies;
  }

  const browser = await pw.chromium.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  try {
    const contextOptions = {
      viewport: { width: 1440, height: 900 },
      ...(opts.storageState ? { storageState: opts.storageState } : {}),
    };
    const context = await browser.newContext(contextOptions);
    if (!opts.storageState && clonedCookies.length > 0) {
      await context.addCookies(clonedCookies);
    }

    const page = await context.newPage();
    page.setDefaultTimeout(opts.timeout);

    if (inspectTarget) {
      await runInspect(page, inspectTarget, opts.timeout, preset);
      process.exitCode = 0;
    } else {
      const code = await runScenario(page, scenarioData, { ...opts, baseUrl: validatedBase }, preset);
      process.exitCode = code;
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  const payload = {
    ok: false,
    error: truncateText(err?.message || String(err), 320),
  };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exit(1);
});
