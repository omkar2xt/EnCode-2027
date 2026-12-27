/* Real end-to-end browser test suite driving dist/index.html in headless Chrome via CDP.
 * Uses only Node.js built-ins (no npm packages required).
 * Run with: node tests/browser_e2e.cjs [--shots <dir>]
 */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');

const DIST = path.resolve(__dirname, '..', 'dist');
const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
];
const CHROME = CHROME_CANDIDATES.find(p => fs.existsSync(p));
if (!CHROME) {
  console.error('No Chrome/Edge binary found.');
  process.exit(1);
}

const shotsIdx = process.argv.indexOf('--shots');
const SHOTS_DIR = shotsIdx >= 0 ? path.resolve(process.argv[shotsIdx + 1]) : null;
if (SHOTS_DIR) fs.mkdirSync(SHOTS_DIR, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function startServer() {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      const file = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
      const full = path.join(DIST, file);
      if (!full.startsWith(DIST) || !fs.existsSync(full)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
      fs.createReadStream(full).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function launchChrome(port, userDataDir) {
  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--window-size=1280,900',
    'about:blank',
  ];
  return spawn(CHROME, args, { stdio: ['ignore', 'pipe', 'pipe'] });
}

async function waitForDevTools(port, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = await res.json();
        const page = list.find(t => t.type === 'page');
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('Timed out waiting for Chrome DevTools');
}

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.errors = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
    this.ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.errors.push('Exception: ' + (msg.params?.exceptionDetails?.text || 'unknown'));
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        this.errors.push('Console error: ' + JSON.stringify(msg.params.args));
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error('Eval failed: ' + (res.exceptionDetails.text || JSON.stringify(res.exceptionDetails)));
    }
    return res.result?.value;
  }
  async screenshot(filename) {
    if (!SHOTS_DIR) return;
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SHOTS_DIR, filename), Buffer.from(data, 'base64'));
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

async function wait(ms) { return new Promise(r => setTimeout(r, ms)); }

function parseINR(str) {
  const clean = String(str || '').replace(/[^0-9-]/g, '');
  return clean ? Number(clean) : 0;
}

async function getDOMSnapshot(cdp) {
  return cdp.eval(`(() => {
    const stats = [...document.querySelectorAll('#stats dl')].map(dl => ({
      label: dl.querySelector('dt')?.textContent?.trim(),
      value: dl.querySelector('dd')?.textContent?.trim(),
    }));
    const rows = [...document.querySelectorAll('#picks tr')].map(tr => ({
      id: tr.querySelector('td:nth-child(1) strong')?.textContent?.trim(),
      topic: tr.querySelector('td:nth-child(1) small')?.textContent?.trim(),
      fee: tr.querySelector('td:nth-child(2) strong')?.textContent?.trim(),
      views: tr.querySelector('td:nth-child(3) strong')?.textContent?.trim(),
      reason: tr.querySelector('td:nth-child(4)')?.textContent?.trim(),
    }));
    return {
      introHidden: document.getElementById('intro').hidden,
      stateText: document.getElementById('state').textContent.trim(),
      feedbackTitle: document.querySelector('#feedback strong')?.textContent?.trim() || '',
      feedbackBody: document.querySelector('#feedback p')?.textContent?.trim() || '',
      feedbackHidden: document.getElementById('feedback').hidden,
      altHidden: document.getElementById('alternative').hidden,
      altTitle: document.getElementById('altTitle')?.textContent?.trim() || '',
      approvalHidden: document.getElementById('approval').hidden,
      approveDisabled: document.getElementById('approve').disabled,
      notices: [...document.querySelectorAll('#notices .notice')].map(n => n.textContent.trim()),
      pills: [...document.querySelectorAll('#constraints .pill')].map(p => p.textContent.replace('×','').trim()),
      stats,
      rows,
    };
  })()`);
}

function assertDOMInvariants(snap, label, excludedIds = []) {
  const budgetStr = snap.stats.find(s => s.label === 'Budget')?.value;
  const allocStr = snap.stats.find(s => s.label === 'Allocated fees')?.value;
  const remStr = snap.stats.find(s => s.label === 'Unallocated')?.value;
  const budget = parseINR(budgetStr);
  const alloc = parseINR(allocStr);
  const rem = parseINR(remStr);
  const rowSum = snap.rows.reduce((s, r) => s + parseINR(r.fee), 0);
  assert.equal(alloc, rowSum, `${label}: displayed allocated (${alloc}) != sum of row fees (${rowSum})`);
  assert.ok(alloc <= budget, `${label}: allocated (${alloc}) > budget (${budget})`);
  assert.equal(rem, budget - alloc, `${label}: unallocated (${rem}) != budget - alloc (${budget - alloc})`);
  for (const ex of excludedIds) {
    assert.ok(!snap.rows.some(r => r.id === ex), `${label}: excluded creator ${ex} present in DOM`);
  }
  return { budget, alloc, rem };
}

async function waitForApp(cdp, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const ok = await cdp.eval(`document.readyState === 'complete' && typeof window.SpendPlanner === 'object' && !!document.getElementById('form')?.onsubmit`);
      if (ok) return;
    } catch {}
    await wait(100);
  }
  throw new Error('App did not finish initializing');
}

async function submitBrief(cdp, text) {
  await waitForApp(cdp);
  const dbg = await cdp.eval(`(() => {
    const form = document.getElementById('form');
    const ta = document.getElementById('brief');
    const btn = document.getElementById('send');
    ta.value = ${JSON.stringify(text)};
    const hasHandler = typeof form.onsubmit === 'function';
    btn.click();
    return { hasHandler, taLen: ta.value.length, href: location.href };
  })()`);
  // Wait for async submit handler to finish (send button re-enabled)
  const start = Date.now();
  while (Date.now() - start < 5000) {
    await wait(60);
    const done = await cdp.eval(`!document.getElementById('send').disabled`);
    if (done) break;
  }
  await wait(80);
  return dbg;
}

async function freshSession(cdp, url) {
  await cdp.send('Page.navigate', { url: url + '?fresh=1' });
  await wait(150);
  await waitForApp(cdp);
  await submitBrief(cdp, 'We are launching a sunscreen for college students and have ₹10 lakh.');
  const snap = await getDOMSnapshot(cdp);
  if (!snap.introHidden) {
    const extra = await cdp.eval(`(async () => {
      try {
        const res = await BriefLanguage.interpretWithContext('We are launching a sunscreen for college students and have ₹10 lakh.', { hasPlan: false, availableTopics: MODEL.topics, availableCreators: MODEL.creators.map(c=>c.id) });
        return { lm: typeof globalThis.LanguageModel, kind: res.kind, topic: res.topic, engine: res.engine, err: res.llmFallbackReason, sendDis: document.getElementById('send').disabled, taVal: document.getElementById('brief').value, url: location.href };
      } catch (e) { return { caught: String(e), stack: e.stack }; }
    })()`);
    console.error('FRESH SESSION DEBUG:', JSON.stringify({ errors: cdp.errors, feedbackTitle: snap.feedbackTitle, feedbackBody: snap.feedbackBody, extra }));
  }
  assert.equal(snap.introHidden, true, 'freshSession did not transition out of intro');
  assert.equal(snap.stateText, 'Draft for review');
  assert.ok(snap.rows.length > 0, 'freshSession produced 0 creator rows');
  assertDOMInvariants(snap, 'freshSession');
  return snap;
}

(async () => {
  const { server, port } = await startServer();
  const baseUrl = `http://127.0.0.1:${port}/index.html`;
  const debugPort = 9222 + Math.floor(Math.random() * 500);
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'sir-chrome-'));
  const chrome = launchChrome(debugPort, tmpProfile);
  let cdp = null;
  let passed = 0;

  async function runCase(name, fn) {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  }

  try {
    const wsUrl = await waitForDevTools(debugPort);
    cdp = new CDPClient(wsUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

    // Capture intro landing screenshot
    await cdp.send('Page.navigate', { url: baseUrl + '?fresh=1' });
    await wait(150);
    await waitForApp(cdp);
    await cdp.screenshot('01_landing.png');

    // === ALL 8 REGRESSION CASES IN REAL BROWSER DOM ===
    await runCase('E2E REG-1: "Can you explain how I approve the plan?" stays in draft', async () => {
      const before = await freshSession(cdp, baseUrl);
      await submitBrief(cdp, 'Can you explain how I approve the plan?');
      const after = await getDOMSnapshot(cdp);
      if (cdp.errors.length) console.error('CDP ERRORS:', cdp.errors);
      assert.equal(after.stateText, 'Draft for review');
      assert.equal(after.approvalHidden, true);
      assert.deepEqual(after.rows.map(r => r.id), before.rows.map(r => r.id));
      assert.match(after.feedbackTitle, /approve/i, 'Got snapshot: ' + JSON.stringify({ feedbackHidden: after.feedbackHidden, feedbackTitle: after.feedbackTitle, feedbackBody: after.feedbackBody }));
    });

    await runCase('E2E REG-2: "Don’t approve this plan yet." stays in draft', async () => {
      const before = await freshSession(cdp, baseUrl);
      await submitBrief(cdp, 'Don’t approve this plan yet.');
      const after = await getDOMSnapshot(cdp);
      assert.equal(after.stateText, 'Draft for review');
      assert.equal(after.approvalHidden, true);
      assert.deepEqual(after.rows.map(r => r.id), before.rows.map(r => r.id));
    });

    await runCase('E2E REG-3: "Do not include C0799." excludes C0799 and never pins/buys it', async () => {
      await freshSession(cdp, baseUrl);
      await submitBrief(cdp, 'Do not include C0799.');
      const after = await getDOMSnapshot(cdp);
      assert.equal(after.stateText, 'Draft for review');
      assert.ok(after.pills.some(p => p.includes('Excluded: C0799')));
      assertDOMInvariants(after, 'REG-3', ['C0799']);
    });

    await runCase('E2E REG-4: "Cut the budget by 20%." -> ₹8,00,000', async () => {
      await freshSession(cdp, baseUrl);
      await submitBrief(cdp, 'Cut the budget by 20%.');
      const after = await getDOMSnapshot(cdp);
      const inv = assertDOMInvariants(after, 'REG-4');
      assert.equal(inv.budget, 800000);
    });

    await runCase('E2E REG-5: "Cut the budget from ₹10 lakh to ₹6 lakh." -> ₹6,00,000', async () => {
      await freshSession(cdp, baseUrl);
      await submitBrief(cdp, 'Cut the budget from ₹10 lakh to ₹6 lakh.');
      const after = await getDOMSnapshot(cdp);
      const inv = assertDOMInvariants(after, 'REG-5');
      assert.equal(inv.budget, 600000);
    });

    await runCase('E2E REG-6: "Exclude C1259 and cut the budget to ₹6 lakh." applies both', async () => {
      await freshSession(cdp, baseUrl);
      await submitBrief(cdp, 'Exclude C1259 and cut the budget to ₹6 lakh.');
      const after = await getDOMSnapshot(cdp);
      const inv = assertDOMInvariants(after, 'REG-6', ['C1259']);
      assert.equal(inv.budget, 600000);
      await cdp.screenshot('04_compound_revised.png');
    });

    await runCase('E2E REG-7: Fresh brief with 18–24 age range & ₹10 lakh', async () => {
      await cdp.send('Page.navigate', { url: baseUrl + '?fresh=1' });
      await wait(300);
      await submitBrief(cdp, 'Launch sunscreen to 18–24 year olds with a budget of ₹10 lakh.');
      const after = await getDOMSnapshot(cdp);
      const inv = assertDOMInvariants(after, 'REG-7');
      assert.equal(inv.budget, 1000000);
      assert.ok(after.notices.some(n => /no viewer age/i.test(n)));
      await cdp.screenshot('02_initial_draft.png');
    });

    await runCase('E2E REG-8: "What if we cut the budget in half?" shows alternative without mutating draft, then Adopt works', async () => {
      const before = await freshSession(cdp, baseUrl);
      await submitBrief(cdp, 'What if we cut the budget in half?');
      const after = await getDOMSnapshot(cdp);
      assert.equal(after.altHidden, false);
      assert.equal(parseINR(after.stats.find(s => s.label === 'Budget').value), 1000000);
      assert.deepEqual(after.rows.map(r => r.id), before.rows.map(r => r.id));
      await cdp.screenshot('03_hypothetical_alt.png');
      // Now adopt the alternative explicitly!
      await cdp.eval(`document.getElementById('adoptAlt').click()`);
      await wait(200);
      const adopted = await getDOMSnapshot(cdp);
      assert.equal(adopted.altHidden, true);
      assert.equal(adopted.stateText, 'Draft for review');
      const inv = assertDOMInvariants(adopted, 'REG-8-adopted');
      assert.equal(inv.budget, 500000);
    });

    // === MULTI-TURN, APPROVAL, REFRESH, EDIT-AFTER-APPROVAL, CONFLICT, UNKNOWN ===
    await runCase('E2E FLOW: Conflict preserves draft, approval persists across refresh, edit returns to draft', async () => {
      const start = await freshSession(cdp, baseUrl);
      // Conflicting command preserves draft
      await submitBrief(cdp, 'Include C0799 and exclude C0799');
      const afterConflict = await getDOMSnapshot(cdp);
      assert.equal(afterConflict.stateText, 'Draft for review');
      assert.match(afterConflict.feedbackTitle, /Clarification/i);
      assert.deepEqual(afterConflict.rows.map(r => r.id), start.rows.map(r => r.id));

      // Approve explicitly
      await submitBrief(cdp, 'Approve this plan');
      const approved = await getDOMSnapshot(cdp);
      assert.equal(approved.stateText, 'Approved');
      assert.equal(approved.approvalHidden, false);
      assert.equal(approved.approveDisabled, true);
      await cdp.screenshot('05_approved.png');

      // Reload page (without fresh=1) -> approved state MUST persist!
      await cdp.send('Page.navigate', { url: baseUrl });
      await wait(350);
      const reloaded = await getDOMSnapshot(cdp);
      assert.equal(reloaded.stateText, 'Approved');
      assert.equal(reloaded.approvalHidden, false);
      assertDOMInvariants(reloaded, 'after-refresh');

      // Edit after approval -> MUST return to Draft and hide approval banner!
      await submitBrief(cdp, 'Exclude C1259');
      const editedAfter = await getDOMSnapshot(cdp);
      assert.equal(editedAfter.stateText, 'Draft for review');
      assert.equal(editedAfter.approvalHidden, true);
      assert.equal(editedAfter.approveDisabled, false);
      assertDOMInvariants(editedAfter, 'edit-after-approval', ['C1259']);

      // Re-approve works!
      await cdp.eval(`document.getElementById('approve').click()`);
      await wait(200);
      const reapproved = await getDOMSnapshot(cdp);
      assert.equal(reapproved.stateText, 'Approved');
    });

    await runCase('E2E FLOW: Vague brief asks clarification; unsupported Food brief explains closest match; zero budget safe', async () => {
      await cdp.send('Page.navigate', { url: baseUrl + '?fresh=1' });
      await wait(300);
      await submitBrief(cdp, 'Help me plan my launch');
      const vague = await getDOMSnapshot(cdp);
      assert.equal(vague.introHidden, false);
      assert.match(vague.feedbackTitle, /Clarification/i);

      await submitBrief(cdp, 'Launch a vegan snack bar with ₹8 lakh');
      const food = await getDOMSnapshot(cdp);
      assert.equal(food.introHidden, true);
      assert.ok(food.notices.some(n => /Food/i.test(n)));
      assertDOMInvariants(food, 'food-brief');

      await submitBrief(cdp, 'Set budget to ₹0');
      const zero = await getDOMSnapshot(cdp);
      assert.equal(zero.rows.length, 0);
      const inv = assertDOMInvariants(zero, 'zero-budget');
      assert.equal(inv.budget, 0);
      assert.equal(inv.alloc, 0);
    });

    await runCase('E2E FLOW: Method & data modal opens cleanly with replay comparison & creator list', async () => {
      await cdp.eval(`document.getElementById('methodBtn').click()`);
      await wait(200);
      const modalOpen = await cdp.eval(`document.getElementById('method').open`);
      const modalText = await cdp.eval(`document.getElementById('methodBody').textContent`);
      assert.equal(modalOpen, true);
      assert.match(modalText, /recent avg/i);
      assert.match(modalText, /most-followed/i);
      assert.match(modalText, /C0799/);
      await cdp.screenshot('06_method_modal.png');
      await cdp.eval(`document.getElementById('close').click()`);
    });

    await runCase('E2E FLOW: Unblock pill removes exclusion cleanly', async () => {
      await freshSession(cdp, baseUrl);
      await submitBrief(cdp, 'Exclude C1259');
      let snap = await getDOMSnapshot(cdp);
      assert.ok(snap.pills.some(p => p.includes('C1259')));
      await cdp.eval(`document.querySelector('#constraints button[data-action="unblock"]').click()`);
      await wait(250);
      snap = await getDOMSnapshot(cdp);
      assert.ok(!snap.pills.some(p => p.includes('C1259')));
      assertDOMInvariants(snap, 'after-unblock-pill');
    });

    await runCase('E2E MOBILE: Viewport 390x844 renders without horizontal overflow', async () => {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
      await freshSession(cdp, baseUrl);
      const overflow = await cdp.eval(`document.documentElement.scrollWidth > window.innerWidth + 2`);
      assert.equal(overflow, false, 'Horizontal overflow detected on 390px mobile viewport');
      await cdp.screenshot('07_mobile_draft.png');
    });

    assert.equal(cdp.errors.length, 0, 'Console/runtime errors: ' + cdp.errors.join(' | '));
    console.log(`\nBrowser E2E Complete: ${passed} passed, 0 failed, 0 console errors.`);
  } finally {
    if (cdp) cdp.close();
    try { chrome.kill(); } catch {}
    server.close();
    try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch {}
  }
})();
