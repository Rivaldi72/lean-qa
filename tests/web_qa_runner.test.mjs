import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.resolve(TEST_DIR, '..', 'skills', 'lean-qa', 'scripts', 'web_qa_runner.mjs');

// Minimal valid 1x1 PNG (red pixel)
const ONE_PX_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

let mainServer;
let mainUrl;
let crossOriginServer;
let crossOriginUrl;
let tmpRoot;

function runRunner(args, envExtra = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RUNNER, ...args], {
      env: { ...process.env, ...envExtra },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Runner timed out after 30000ms: ${args.join(' ')}`));
    }, 30000);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const lines = stdout.trim().split('\n').filter(Boolean);
      let json = null;
      if (lines.length > 0) {
        try {
          json = JSON.parse(lines[lines.length - 1]);
        } catch {
          json = null;
        }
      }
      resolve({ status: code, stdout, stderr, json });
    });
  });
}

function writeScenario(name, scenario) {
  const filePath = path.join(tmpRoot, `${name}.json`);
  fs.writeFileSync(filePath, JSON.stringify(scenario, null, 2), 'utf8');
  return filePath;
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lean-qa-web-test-'));

  crossOriginServer = http.createServer((req, res) => {
    if (req.url === '/cors-img.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(ONE_PX_PNG);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => crossOriginServer.listen(0, '127.0.0.1', resolve));
  const crossPort = crossOriginServer.address().port;
  crossOriginUrl = `http://127.0.0.1:${crossPort}`;

  mainServer = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];

    if (reqPath === '/ok.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(ONE_PX_PNG);
      return;
    }
    if (reqPath === '/missing.png' || reqPath === '/expected-404') {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('missing');
      return;
    }
    if (reqPath === '/expected-422') {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'validation failed' }));
      return;
    }
    if (reqPath === '/delayed-422') {
      setTimeout(() => {
        res.writeHead(422, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'delayed validation failed' }));
      }, 250);
      return;
    }
    if (reqPath === '/boom-500') {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('internal error');
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (reqPath === '/') {
      res.end(`<!doctype html>
        <html lang="en">
          <head><title>Fixture Home</title></head>
          <body>
            <h1>Welcome Fixture</h1>
            <button data-testid="primary-btn" wire:click="saveItem">Save Item</button>
            <input name="email" placeholder="Work email" />
            <select name="region"><option value="a">Alpha</option><option value="b">Beta</option></select>
            <a href="/images">Images</a>
            <div id="good-area"><img src="/ok.png" alt="ok" /></div>
          </body>
        </html>`);
      return;
    }
    if (reqPath === '/images') {
      res.end(`<!doctype html>
        <html lang="en">
          <head><title>Images Fixture</title></head>
          <body>
            <div id="clean-box"><img src="/ok.png" alt="clean" /></div>
            <div id="dirty-box"><img src="/missing.png" alt="broken" /></div>
          </body>
        </html>`);
      return;
    }
    if (reqPath === '/canvas') {
      res.end(`<!doctype html>
        <html lang="en">
          <head><title>Canvas Fixture</title></head>
          <body>
            <canvas id="painted" width="60" height="40"></canvas>
            <canvas id="blank" width="60" height="40"></canvas>
            <canvas id="tainted" width="60" height="40"></canvas>
            <script>
              const p = document.getElementById('painted').getContext('2d');
              p.fillStyle = '#3ddc97';
              p.fillRect(0, 0, 60, 40);

              const img = new Image();
              img.onload = () => {
                const t = document.getElementById('tainted').getContext('2d');
                t.drawImage(img, 0, 0, 60, 40);
                const flag = document.createElement('div');
                flag.id = 'tainted-ready';
                flag.textContent = 'ready';
                document.body.appendChild(flag);
              };
              img.src = '${crossOriginUrl}/cors-img.png';
            </script>
          </body>
        </html>`);
      return;
    }
    if (reqPath === '/statuses') {
      res.end(`<!doctype html>
        <html lang="en">
          <head><title>Statuses Fixture</title></head>
          <body>
            <button id="hit-404" onclick="fetch('/expected-404')">404</button>
            <button id="hit-422" onclick="fetch('/expected-422')">422</button>
            <button id="hit-delayed-422" onclick="fetch('/delayed-422')">Delayed 422</button>
            <button id="hit-500" onclick="fetch('/boom-500')">500</button>
          </body>
        </html>`);
      return;
    }
    res.end('<html><body>fallback</body></html>');
  });

  await new Promise((resolve) => mainServer.listen(0, '127.0.0.1', resolve));
  const mainPort = mainServer.address().port;
  mainUrl = `http://127.0.0.1:${mainPort}`;
});

after(async () => {
  await new Promise((resolve) => mainServer.close(resolve));
  await new Promise((resolve) => crossOriginServer.close(resolve));
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('1. --inspect returns compact JSON under 2 KB with interactive elements', async () => {
  const res = await runRunner(['--inspect', mainUrl]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.preset, 'generic');
  assert.ok(Buffer.byteLength(res.stdout.trim(), 'utf8') < 2000);
  assert.ok(res.json.elements.buttons.length >= 1);
  assert.ok(res.json.elements.inputs.length >= 1);
  assert.ok(res.json.elements.selects.length >= 1);
  assert.ok(res.json.elements.links.length >= 1);
});

test('2. batch PASS writes bundle.json to disk with bundle_path', async () => {
  const artifactDir = path.join(tmpRoot, 'artifacts-pass');
  const scenarioPath = writeScenario('pass', {
    name: 'Fixture Smoke',
    baseUrl: mainUrl,
    steps: [
      { action: 'goto', url: '/' },
      { action: 'assert_text', text: 'Welcome Fixture' },
      { action: 'assert_no_overflow' },
      { action: 'assert_no_broken_images', selector: '#good-area' },
    ],
  });
  const res = await runRunner(['--scenario', scenarioPath, '--artifact-dir', artifactDir]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.passed, 4);
  assert.equal(res.json.failed, 0);
  const expectedBundle = path.resolve(artifactDir, 'bundle.json');
  assert.equal(res.json.bundle_path, expectedBundle);
  assert.equal(fs.existsSync(expectedBundle), true);
  const diskBundle = JSON.parse(fs.readFileSync(expectedBundle, 'utf8'));
  assert.equal(diskBundle.steps.length, 4);
  assert.equal(diskBundle.bundle_path, expectedBundle);
  const pngs = fs.readdirSync(artifactDir).filter((f) => f.endsWith('.png') || f.endsWith('.webp'));
  assert.equal(pngs.length, 0, 'passing run without checkpoint must not write screenshots');
});

test('3. scenario-root allowedHttpStatuses merges with step-level and still fails on 500', async () => {
  const artifactDirOk = path.join(tmpRoot, 'artifacts-allow-ok');
  const allowOkPath = writeScenario('allow-ok', {
    name: 'Merged Allowlist Pass',
    baseUrl: mainUrl,
    allowedHttpStatuses: [404],
    steps: [
      { action: 'goto', url: '/statuses' },
      { action: 'click', selector: '#hit-404' },
      { action: 'wait_idle' },
      { action: 'click', selector: '#hit-422', allowedHttpStatuses: [422] },
      { action: 'wait_idle' },
    ],
  });
  const okRes = await runRunner(['--scenario', allowOkPath, '--artifact-dir', artifactDirOk]);
  assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr);
  assert.equal(okRes.json.passiveErrors.httpErrors.length, 0);

  const artifactDirFail = path.join(tmpRoot, 'artifacts-allow-fail');
  const allowFailPath = writeScenario('allow-fail', {
    name: 'Unexpected 500 Fails',
    baseUrl: mainUrl,
    allowedHttpStatuses: [404],
    steps: [
      { action: 'goto', url: '/statuses' },
      { action: 'click', selector: '#hit-500', allowedHttpStatuses: [422] },
      { action: 'wait_idle' },
    ],
  });
  const failRes = await runRunner(['--scenario', allowFailPath, '--artifact-dir', artifactDirFail]);
  assert.equal(failRes.status, 1, failRes.stdout + failRes.stderr);
  assert.equal(failRes.json.ok, false);
  assert.ok(failRes.json.passiveErrors.httpErrors.some((e) => e.status === 500));
});

test('4. assert_no_broken_images respects container selector scoping', async () => {
  const artifactDir = path.join(tmpRoot, 'artifacts-images');
  const scenarioPath = writeScenario('images', {
    name: 'Scoped Images',
    baseUrl: mainUrl,
    allowedHttpStatuses: [404],
    steps: [
      { action: 'goto', url: '/images' },
      { action: 'assert_no_broken_images', selector: '#clean-box' },
      { action: 'assert_no_broken_images', selector: '#dirty-box' },
      { action: 'assert_no_broken_images', selector: '#does-not-exist' },
    ],
  });
  const res = await runRunner(['--scenario', scenarioPath, '--artifact-dir', artifactDir]);
  assert.equal(res.status, 1);
  assert.equal(res.json.steps[1].ok, true, 'clean scoped container must pass despite broken img outside');
  assert.equal(res.json.steps[2].ok, false, 'dirty scoped container must fail');
  assert.equal(res.json.steps[3].ok, false, 'missing container selector must fail cleanly');
  assert.match(res.json.failures[1].error, /not found/i);
});

test('5. assert_canvas_non_empty handles painted, blank, and cross-origin tainted canvas', async () => {
  const artifactDir = path.join(tmpRoot, 'artifacts-canvas');
  const scenarioPath = writeScenario('canvas', {
    name: 'Canvas Checks',
    baseUrl: mainUrl,
    steps: [
      { action: 'goto', url: '/canvas' },
      { action: 'wait_for', selector: '#tainted-ready', state: 'visible' },
      { action: 'assert_canvas_non_empty', selector: '#painted' },
      { action: 'assert_canvas_non_empty', selector: '#blank' },
      { action: 'assert_canvas_non_empty', selector: '#tainted' },
      { action: 'assert_canvas_non_empty', selector: '#tainted', failOnTainted: true },
    ],
  });
  const res = await runRunner(['--scenario', scenarioPath, '--artifact-dir', artifactDir]);
  assert.equal(res.status, 1);
  assert.equal(res.json.steps[2].ok, true, 'painted canvas must pass');
  assert.equal(res.json.steps[3].ok, false, 'blank canvas must fail');
  assert.equal(res.json.steps[4].ok, true, 'tainted canvas must pass with warning by default');
  assert.equal(res.json.steps[4].warning, 'cross_origin_tainted_canvas_pixel_read_blocked');
  assert.ok(Array.isArray(res.json.warnings) && res.json.warnings.length === 1);
  assert.equal(res.json.steps[5].ok, false, 'tainted canvas must fail when failOnTainted is true');
});

test('6. --cdp-port 9222 fails fast with launch_qa_chrome.sh 9223 hint', async () => {
  const res = await runRunner(['--inspect', mainUrl, '--cdp-port', '9222']);
  assert.equal(res.status, 1);
  assert.equal(res.json.ok, false);
  assert.match(res.json.error, /launch_qa_chrome\.sh 9223/);
});

test('7. stdout JSON stays under 4000 bytes while bundle.json keeps all steps', async () => {
  const artifactDir = path.join(tmpRoot, 'artifacts-budget');
  const steps = [{ action: 'goto', url: '/' }];
  for (let i = 0; i < 65; i += 1) {
    steps.push({ action: 'assert_visible', selector: 'h1' });
  }
  const scenarioPath = writeScenario('budget', {
    name: 'Byte Budget Test',
    baseUrl: mainUrl,
    steps,
  });
  const res = await runRunner(['--scenario', scenarioPath, '--artifact-dir', artifactDir]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(Buffer.byteLength(res.stdout.trim(), 'utf8') <= 4000, `stdout exceeded 4000 bytes: ${Buffer.byteLength(res.stdout.trim(), 'utf8')}`);
  const bundle = JSON.parse(fs.readFileSync(path.join(artifactDir, 'bundle.json'), 'utf8'));
  assert.equal(bundle.steps.length, 66);
});

test('8. preset switching loads distinct inspectAttributes', async () => {
  const genericRes = await runRunner(['--inspect', mainUrl, '--preset', 'generic']);
  assert.equal(genericRes.status, 0);
  const genericBtn = genericRes.json.elements.buttons[0];
  assert.equal(genericBtn['data-testid'], 'primary-btn');
  assert.equal(genericBtn['wire:click'], undefined);

  const livewireRes = await runRunner(['--inspect', mainUrl, '--preset', 'laravel-livewire']);
  assert.equal(livewireRes.status, 0);
  const lwBtn = livewireRes.json.elements.buttons[0];
  assert.equal(lwBtn['wire:click'], 'saveItem');
});

test('9. delayed expected 422 stays scoped to initiating step without leaking into later steps', async () => {
  const artifactDir = path.join(tmpRoot, 'artifacts-delayed-422');
  const delayedPassPath = writeScenario('delayed-pass', {
    name: 'Delayed 422 Scoped',
    baseUrl: mainUrl,
    steps: [
      { action: 'goto', url: '/statuses' },
      { action: 'click', selector: '#hit-delayed-422', allowedHttpStatuses: [422] },
      { action: 'assert_visible', selector: '#hit-422' },
      { action: 'wait_idle' },
    ],
  });
  const passRes = await runRunner(['--scenario', delayedPassPath, '--artifact-dir', artifactDir]);
  assert.equal(passRes.status, 0, passRes.stdout + passRes.stderr);
  assert.equal(passRes.json.passiveErrors.httpErrors.length, 0, 'delayed 422 from step 1 must stay suppressed');

  const artifactDirLeak = path.join(tmpRoot, 'artifacts-leak-422');
  const leakFailPath = writeScenario('leak-check', {
    name: 'No Cross-Step Leak',
    baseUrl: mainUrl,
    steps: [
      { action: 'goto', url: '/statuses' },
      { action: 'click', selector: '#hit-delayed-422', allowedHttpStatuses: [422] },
      { action: 'wait_idle' },
      { action: 'click', selector: '#hit-422' },
      { action: 'wait_idle' },
    ],
  });
  const leakRes = await runRunner(['--scenario', leakFailPath, '--artifact-dir', artifactDirLeak]);
  assert.equal(leakRes.status, 0);
  assert.equal(
    leakRes.json.passiveErrors.httpErrors.filter((e) => e.status === 422 && e.step === 3).length,
    1,
    'unexpected 422 initiated by step 3 must still be recorded'
  );
});

test('10. port validation catches 09222, 99999, and 9222abc; URL guard rejects non-http schemes', async () => {
  for (const badPort of ['09222', '99999', '9222abc']) {
    const res = await runRunner(['--inspect', mainUrl, '--cdp-port', badPort]);
    assert.equal(res.status, 1, `expected failure for port ${badPort}`);
    assert.equal(res.json.ok, false);
  }
  const zeroPadded = await runRunner(['--inspect', mainUrl, '--cdp-port', '09222']);
  assert.match(zeroPadded.json.error, /launch_qa_chrome\.sh 9223/);

  for (const badUrl of ['file:///etc/passwd', 'javascript:alert(1)']) {
    const res = await runRunner(['--inspect', badUrl]);
    assert.equal(res.status, 1, `expected failure for URL ${badUrl}`);
    assert.match(res.json.error, /http:|https:/i);
  }
});

test('11. --inspect redacts sensitive query parameters from finalUrl', async () => {
  const res = await runRunner(['--inspect', `${mainUrl}/?token=supersecret&safe=1`]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(!res.json.finalUrl.includes('supersecret'), 'token value must be redacted');
  assert.ok(res.json.finalUrl.includes('token=REDACTED'));
  assert.ok(res.json.finalUrl.includes('safe=1'));
});
