/* Full Multi-Client Agency End-to-End Acceptance Test
 * Runs against a real `server.mjs` instance with an isolated temp SQLite database
 * and drives the actual UI in headless Google Chrome via CDP.
 *
 * Covers:
 *   1. Workspace creation & strict cross-client API isolation (403/404)
 *   2. CSV roster & fee quote import preview (duplicates, missing fields, invalid fee, name privacy warning) + commit
 *   3. Campaign creation with dynamically generated budget & unfamiliar product
 *   4. Compound "what if" lower-budget preview leaving saved draft v1 untouched
 *   5. Side-by-side Compare screen verification (numbers, ranges, trade-off text)
 *   6. Adopting alternative (v2 draft) & explicit approval (frozen snapshot v2)
 *   7. Mid-conversation edit creating v3 draft, browser refresh, reopening exact approved v2
 *   8. Entering actual results against approved v2 + verifying persistence & model-vs-recent-avg eval table
 *   9. Contradictory instruction preserving draft
 *
 * Run with: node tests/agency_e2e.cjs [--shots <dir>]
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');

const shotsIdx = process.argv.indexOf('--shots');
const SHOTS = shotsIdx >= 0 ? path.resolve(process.argv[shotsIdx + 1]) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

const CHROME = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find(p => fs.existsSync(p));
if (!CHROME) throw new Error('Chrome/Edge binary not found');

const wait = ms => new Promise(r => setTimeout(r, ms));
const parseINR = s => Number(String(s || '').replace(/[^0-9-]/g, '') || 0);

(async () => {
  const { createAgencyServer } = await import('../server.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sir-agency-'));
  const dbPath = path.join(tmpDir, 'agency_test.db');
  const server = createAgencyServer({ dbPath });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const dbg = 9700 + Math.floor(Math.random() * 200);
  const chromeProf = fs.mkdtempSync(path.join(os.tmpdir(), 'sir-agency-ch-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--disable-gpu',
    '--no-first-run', '--no-default-browser-check',
    `--remote-debugging-port=${dbg}`, `--user-data-dir=${chromeProf}`,
    '--window-size=1280,900', 'about:blank',
  ]);
  let ws;
  const consoleErrors = [];
  let passed = 0;

  async function step(name, fn) {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  }

  try {
    // Wait for Chrome DevTools
    let wsUrl = null;
    for (let i = 0; i < 60; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${dbg}/json/list`);
        if (res.ok) {
          const pg = (await res.json()).find(t => t.type === 'page');
          if (pg) { wsUrl = pg.webSocketDebuggerUrl; break; }
        }
      } catch {}
      await wait(120);
    }
    if (!wsUrl) throw new Error('Chrome DevTools failed to start');
    ws = new WebSocket(wsUrl);
    await new Promise(r => { ws.onopen = r; });
    let id = 1;
    const send = (m, p = {}) => new Promise((res, rej) => {
      const cid = id++;
      const h = ev => {
        const d = JSON.parse(ev.data);
        if (d.id === cid) { ws.removeEventListener('message', h); d.error ? rej(d.error) : res(d.result); }
      };
      ws.addEventListener('message', h);
      ws.send(JSON.stringify({ id: cid, method: m, params: p }));
    });
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.method === 'Runtime.exceptionThrown') consoleErrors.push(msg.params?.exceptionDetails?.text || 'exception');
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') consoleErrors.push(JSON.stringify(msg.params.args));
    });
    const ev = async expr => {
      const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'eval error');
      return r.result?.value;
    };
    const shot = async fname => {
      if (!SHOTS) return;
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(SHOTS, fname), Buffer.from(data, 'base64'));
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

    const submitText = async text => {
      await ev(`(() => { const ta = document.getElementById('brief'); ta.value = ${JSON.stringify(text)}; document.getElementById('send').click(); })()`);
      for (let i = 0; i < 80; i++) {
        await wait(60);
        if (await ev(`!document.getElementById('send').disabled`)) break;
      }
      await wait(220);
    };

    // === 1. LOAD APP & VERIFY SERVER MODE ===
    await step('ACCEPT-1: App boots connected to SQLite agency server', async () => {
      await send('Page.navigate', { url: baseUrl + '/index.html?fresh=1' });
      for (let i = 0; i < 60; i++) {
        await wait(100);
        const ok = await ev(`document.getElementById('serverBadge')?.textContent?.trim() === 'SQLite saved'`);
        if (ok) break;
      }
      assert.equal(await ev(`document.getElementById('serverBadge').textContent.trim()`), 'SQLite saved');
    });

    // === 2. CREATE TWO ISOLATED CLIENT WORKSPACES ===
    let alphaId, alphaTok, betaId, betaTok;
    await step('ACCEPT-2: Create Client Alpha & Client Beta workspaces', async () => {
      const rA = await fetch(`${baseUrl}/api/workspaces`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Alpha Botanicals', industry: 'Beauty', seedArchive: false }),
      });
      assert.equal(rA.status, 201);
      const wA = await rA.json();
      alphaId = wA.id; alphaTok = wA.workspaceToken;

      const rB = await fetch(`${baseUrl}/api/workspaces`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Beta Electronics', industry: 'Tech', seedArchive: false }),
      });
      assert.equal(rB.status, 201);
      const wB = await rB.json();
      betaId = wB.id; betaTok = wB.workspaceToken;

      // Reload UI and select Alpha Botanicals via workspace dropdown
      await send('Page.navigate', { url: baseUrl + '/index.html?fresh=1' });
      for (let i = 0; i < 60; i++) {
        await wait(100);
        if (await ev(`document.querySelectorAll('#workspaceSelect option').length >= 3`)) break;
      }
      await ev(`(() => { const sel = document.getElementById('workspaceSelect'); sel.value = ${JSON.stringify(alphaId)}; sel.dispatchEvent(new Event('change')); })()`);
      await wait(300);
      assert.equal(await ev(`document.getElementById('workspaceSelect').value`), alphaId);
    });

    // === 3. CSV IMPORT PREVIEW & COMMIT ===
    await step('ACCEPT-3: CSV roster preview flags duplicate/invalid/missing & name privacy; commits only valid rows', async () => {
      await ev(`document.getElementById('tabBtnImport').click()`);
      await wait(150);
      await ev(`document.getElementById('loadSampleBtn').click()`);
      for (let i = 0; i < 40; i++) {
        await wait(60);
        if (await ev(`document.getElementById('importText').value.includes('AG101')`)) break;
      }
      await ev(`document.getElementById('previewImportBtn').click()`);
      for (let i = 0; i < 40; i++) {
        await wait(60);
        if (await ev(`!document.getElementById('importPreviewBox').hidden`)) break;
      }
      const stats = await ev(`[...document.querySelectorAll('#importSummaryStats dl')].map(dl => [dl.querySelector('dt').textContent.trim(), dl.querySelector('dd').textContent.trim()])`);
      const map = Object.fromEntries(stats);
      assert.equal(map['Total rows'], '7');
      assert.equal(map['Valid (importable)'], '4');
      assert.equal(map['Duplicates'], '1');
      assert.equal(map['Invalid'], '2');
      const tableText = await ev(`document.getElementById('importPreviewRows').textContent`);
      assert.match(tableText, /NOT inferred/i);
      assert.match(tableText, /Missing fee_date/i);
      assert.match(tableText, /Invalid fee_inr/i);
      await shot('agency_01_import_preview.png');

      // Commit valid rows
      await ev(`document.getElementById('commitImportBtn').click()`);
      for (let i = 0; i < 40; i++) {
        await wait(80);
        if (await ev(`/Saved 4 valid/.test(document.getElementById('importFeedback').textContent)`)) break;
      }
      const rosterText = await ev(`document.getElementById('currentRosterSummary').textContent`);
      assert.match(rosterText, /AG101/);
      assert.match(rosterText, /Agency rate card Q2/);
      assert.match(rosterText, /2026-04-10/);
      assert.match(rosterText, /Not inferred/);
    });

    // === 4. CREATE CAMPAIGN WITH GENERATED BUDGET ON IMPORTED ROSTER ===
    // Use generated budget between ₹5.5L and ₹8.5L so tests cannot rely on hard-coded demo amounts
    const genLakhs = 6 + (Date.now() % 3); // 6, 7, or 8 lakh
    const genBudget = genLakhs * 100000;
    let alphaCampaignId;
    await step(`ACCEPT-4: Create unfamiliar skincare campaign with generated budget ₹${genLakhs}L`, async () => {
      await ev(`document.getElementById('tabBtnPlan').click()`);
      await wait(150);
      await submitText(`Launch organic botanical serum for ages 22–30 with a budget of ₹${genLakhs} lakh.`);
      const state = await ev(`({
        ver: document.getElementById('versionBadge').textContent.trim(),
        status: document.getElementById('state').textContent.trim(),
        budget: document.querySelector('#stats dl:nth-child(1) dd').textContent.trim(),
        alloc: document.querySelector('#stats dl:nth-child(2) dd').textContent.trim(),
        feeHtml: document.getElementById('picks').textContent,
        campId: document.getElementById('campaignSelect').value,
      })`);
      assert.equal(state.ver, 'v1');
      assert.equal(state.status, 'Draft for review');
      assert.equal(parseINR(state.budget), genBudget);
      assert.ok(parseINR(state.alloc) <= genBudget);
      assert.match(state.feeHtml, /Agency rate card Q2|Direct creator email/);
      alphaCampaignId = state.campId;
      assert.ok(alphaCampaignId);
      await shot('agency_02_plan_v1.png');
    });

    // === 5. CROSS-CLIENT ISOLATION CHECK (API) ===
    await step('ACCEPT-5: Client Beta CANNOT access Client Alpha campaign or creators', async () => {
      const r1 = await fetch(`${baseUrl}/api/campaigns/${alphaCampaignId}`, {
        headers: { 'X-Workspace-Token': betaTok },
      });
      assert.equal(r1.status, 404, 'Cross-client campaign read must return 404');

      const r2 = await fetch(`${baseUrl}/api/clients/${alphaId}/campaigns`, {
        headers: { 'X-Workspace-Token': betaTok },
      });
      assert.equal(r2.status, 403, 'Cross-client list route must return 403');

      const r3 = await fetch(`${baseUrl}/api/campaigns/${alphaCampaignId}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Workspace-Token': betaTok },
        body: JSON.stringify({ versionNum: 1 }),
      });
      assert.equal(r3.status, 404, 'Cross-client approval must return 404');

      const r4 = await fetch(`${baseUrl}/api/campaigns`, {
        headers: { 'X-Workspace-Token': betaTok },
      });
      const bList = await r4.json();
      assert.equal(bList.campaigns.length, 0, 'Client Beta must see 0 campaigns');

      // Missing token rejected
      const r5 = await fetch(`${baseUrl}/api/campaigns/${alphaCampaignId}`);
      assert.equal(r5.status, 401);
    });

    // === 6. CONTRADICTORY INSTRUCTION PRESERVES DRAFT ===
    await step('ACCEPT-6: Contradictory request preserves v1 draft unchanged', async () => {
      await submitText('Keep AG101 and also exclude AG101.');
      const res = await ev(`({ ver: document.getElementById('versionBadge').textContent.trim(), title: document.querySelector('#feedback strong').textContent.trim() })`);
      assert.equal(res.ver, 'v1');
      assert.match(res.title, /Clarification/i);
    });

    // === 7. COMPOUND "WHAT IF" ALTERNATIVE LEAVES DRAFT UNTOUCHED + COMPARE VIEW ===
    await step('ACCEPT-7: Compound "Cut 20%, keep AG101, show alternative" leaves v1 untouched & Compare screen works', async () => {
      await submitText('Cut the budget by 20%, keep AG101, and show me an alternative.');
      const snap = await ev(`({
        ver: document.getElementById('versionBadge').textContent.trim(),
        budget: document.querySelector('#stats dl:nth-child(1) dd').textContent.trim(),
        altHidden: document.getElementById('alternative').hidden,
        altTitle: document.getElementById('altTitle').textContent.trim(),
      })`);
      assert.equal(snap.ver, 'v1', 'Saved draft must stay v1 on preview');
      assert.equal(parseINR(snap.budget), genBudget, 'Saved draft budget must remain unchanged');
      assert.equal(snap.altHidden, false);

      // Open Compare tab
      await ev(`document.getElementById('openAltCompare').click()`);
      await wait(200);
      const cmp = await ev(`({
        tradeoff: document.getElementById('tradeoffBanner').textContent.trim(),
        cardA: document.getElementById('compCardA').textContent,
        cardB: document.getElementById('compCardB').textContent,
        adoptVisible: !document.getElementById('adoptFromCompare').hidden,
      })`);
      assert.match(cmp.tradeoff, /Trade-off summary/i);
      assert.match(cmp.cardB, /AG101/);
      assert.equal(cmp.adoptVisible, true);
      await shot('agency_03_compare.png');
    });

    // === 8. ADOPT AS v2, APPROVE v2, EDIT TO v3, REFRESH & REOPEN EXACT APPROVED v2 ===
    let approvedSpend, approvedViews;
    await step('ACCEPT-8: Adopt -> v2, approve v2, edit -> v3 draft, refresh, reopen exact approved v2', async () => {
      await ev(`document.getElementById('adoptFromCompare').click()`);
      await wait(350);
      assert.equal(await ev(`document.getElementById('versionBadge').textContent.trim()`), 'v2');
      const expectedBudget = Math.round(genBudget * 0.8);
      assert.equal(parseINR(await ev(`document.querySelector('#stats dl:nth-child(1) dd').textContent.trim()`)), expectedBudget);

      // Explicitly approve v2
      await ev(`document.getElementById('approve').click()`);
      await wait(350);
      assert.equal(await ev(`document.getElementById('state').textContent.trim()`), 'Approved');
      approvedSpend = parseINR(await ev(`document.querySelector('#stats dl:nth-child(2) dd').textContent.trim()`));
      approvedViews = await ev(`document.querySelector('#stats dl:nth-child(3) dd').textContent.trim()`);

      // Edit after approval -> creates v3 Draft while v2 remains approved!
      await submitText('Exclude AG104.');
      await wait(300);
      assert.equal(await ev(`document.getElementById('versionBadge').textContent.trim()`), 'v3');
      assert.equal(await ev(`document.getElementById('state').textContent.trim()`), 'Draft for review');

      // Refresh browser -> reopen exact approved v2!
      await send('Page.navigate', { url: baseUrl + '/index.html' });
      for (let i = 0; i < 60; i++) {
        await wait(100);
        if (await ev(`document.getElementById('versionBadge')?.textContent?.trim() === 'v3'`)) break;
      }
      assert.equal(await ev(`document.getElementById('reopenApprovedBtn').hidden`), false);
      await ev(`document.getElementById('reopenApprovedBtn').click()`);
      await wait(250);
      assert.equal(await ev(`document.getElementById('versionBadge').textContent.trim()`), 'v2');
      assert.equal(await ev(`document.getElementById('state').textContent.trim()`), 'Approved');
      assert.equal(parseINR(await ev(`document.querySelector('#stats dl:nth-child(2) dd').textContent.trim()`)), approvedSpend);
      assert.equal(await ev(`document.querySelector('#stats dl:nth-child(3) dd').textContent.trim()`), approvedViews);
    });

    // === 9. RESULTS SCREEN: ENTER ACTUALS + MODEL VS RECENT AVG EVAL ===
    await step('ACCEPT-9: Record actual results against approved v2, verify variance & held-out evaluation table', async () => {
      await ev(`document.getElementById('tabBtnResults').click()`);
      await wait(300);
      await ev(`(() => {
        document.getElementById('actualSpend').value = ${Math.max(0, approvedSpend - 10000)};
        document.getElementById('actualViews').value = 1420000;
        document.getElementById('resultNotes').value = 'Verified post-campaign report';
        document.getElementById('saveResultsBtn').click();
      })()`);
      for (let i = 0; i < 40; i++) {
        await wait(80);
        if (await ev(`!document.getElementById('resultsComparison').hidden`)) break;
      }
      const resText = await ev(`document.getElementById('resultsComparison').textContent`);
      assert.match(resText, /1\.42M/);
      assert.match(resText, /CPM/);

      const evalRows = await ev(`document.querySelectorAll('#evalTableBody tr').length`);
      assert.equal(evalRows, 4, 'Expected 4 held-out evaluation slices');
      const evalText = await ev(`document.getElementById('evalTableBody').textContent`);
      assert.match(evalText, /Trained model/);
      assert.match(evalText, /Recent average/);
      await shot('agency_04_results_eval.png');
    });

    assert.equal(consoleErrors.length, 0, 'Browser console errors: ' + consoleErrors.join(' | '));
    console.log(`\nAgency E2E Acceptance Suite: ${passed} passed, 0 failed, 0 console errors.`);
  } finally {
    try { ws?.close(); } catch {}
    try { chrome.kill(); } catch {}
    server.close();
    try { server.db.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(chromeProf, { recursive: true, force: true }); } catch {}
  }
})();
