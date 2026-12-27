/* Dedicated browser regression tests for the 4 confirmed Spend It Right bugs:
 *   1. Accidental approval (question or negation must never approve)
 *   2. Reversed creator exclusions ("Do not include C0799." must exclude, never pin/buy)
 *   3. Incorrect percentage cuts ("Cut the budget by 20%." must yield ₹8,00,000)
 *   4. Confusing audience ages with money ("18–24 year olds ... ₹10 lakh" must yield ₹10,00,000)
 *
 * Run with: node tests/regression_4bugs.cjs [--dist <path>]
 */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');

const distIdx = process.argv.indexOf('--dist');
const DIST = distIdx >= 0 ? path.resolve(process.argv[distIdx + 1]) : path.resolve(__dirname, '..', 'dist');
const CHROME = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find(p => fs.existsSync(p));
if (!CHROME) throw new Error('Chrome/Edge binary not found');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const srv = http.createServer((req, res) => {
  const f = (req.url || '/').split('?')[0];
  const p = path.join(DIST, f === '/' ? 'index.html' : f.replace(/^\/+/, ''));
  if (!p.startsWith(DIST) || !fs.existsSync(p)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream' });
  fs.createReadStream(p).pipe(res);
});

const wait = ms => new Promise(r => setTimeout(r, ms));
const parseINR = s => Number(String(s || '').replace(/[^0-9-]/g, '') || 0);

(async () => {
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}/index.html`;
  const dbg = 9600 + Math.floor(Math.random() * 200);
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'sir-reg-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--disable-gpu',
    '--no-first-run', '--no-default-browser-check',
    `--remote-debugging-port=${dbg}`, `--user-data-dir=${prof}`,
    '--window-size=1280,860', 'about:blank',
  ]);
  let ws;
  let failed = 0;
  let passed = 0;

  try {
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
    const ev = async expr => {
      const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'eval error');
      return r.result?.value;
    };
    await send('Page.enable');

    async function loadFresh(withDraft = true) {
      await send('Page.navigate', { url: baseUrl + '?fresh=1' });
      for (let i = 0; i < 60; i++) {
        await wait(80);
        if (await ev(`document.readyState==='complete' && !!document.getElementById('form')?.onsubmit`)) break;
      }
      await ev(`localStorage.clear()`);
      if (withDraft) {
        await submit('We are launching a sunscreen for college students and have ₹10 lakh.');
      }
    }

    async function submit(text) {
      await ev(`(() => { const ta = document.getElementById('brief'); ta.value = ${JSON.stringify(text)}; document.getElementById('send').click(); })()`);
      for (let i = 0; i < 80; i++) {
        await wait(60);
        if (await ev(`!document.getElementById('send').disabled`)) break;
      }
      await wait(80);
    }

    async function readState() {
      return ev(`(() => {
        const st = [...document.querySelectorAll('#stats dl')].map(dl => [dl.querySelector('dt')?.textContent?.trim(), dl.querySelector('dd')?.textContent?.trim()]);
        const rows = [...document.querySelectorAll('#picks tr')].map(tr => tr.querySelector('td:nth-child(1) strong')?.textContent?.trim()).filter(Boolean);
        return {
          status: document.getElementById('state')?.textContent?.trim() || '',
          approved: !document.getElementById('approval')?.hidden,
          budget: Object.fromEntries(st)['Budget'] || '',
          alloc: Object.fromEntries(st)['Allocated fees'] || '',
          topic: document.getElementById('formHint')?.textContent?.trim() || '',
          rows,
        };
      })()`);
    }

    async function check(name, fn) {
      try {
        await fn();
        passed++;
        console.log(`PASS: ${name}`);
      } catch (err) {
        failed++;
        console.error(`FAIL: ${name} -> ${err.message}`);
      }
    }

    await check('BUG-1a: Question about approving stays draft', async () => {
      await loadFresh(true);
      await submit('Can you explain how I approve the plan?');
      const s = await readState();
      assert.equal(s.approved, false, 'Plan was accidentally approved by a question');
      assert.match(s.status, /draft/i);
    });

    await check('BUG-1b: Negated approval (curly apostrophe) stays draft', async () => {
      await loadFresh(true);
      await submit('Don’t approve this plan yet.');
      const s = await readState();
      assert.equal(s.approved, false, 'Plan was accidentally approved despite negation');
      assert.match(s.status, /draft/i);
    });

    await check('BUG-2: "Do not include C0799." excludes C0799 (never pins or buys)', async () => {
      await loadFresh(true);
      await submit('Do not include C0799.');
      const s = await readState();
      assert.ok(!s.rows.includes('C0799'), `C0799 was bought: ${s.rows.join(',')}`);
    });

    await check('BUG-3: "Cut the budget by 20%." sets budget to ₹8,00,000', async () => {
      await loadFresh(true);
      await submit('Cut the budget by 20%.');
      const s = await readState();
      assert.equal(parseINR(s.budget), 800000, `Expected 800000, got ${s.budget}`);
    });

    await check('BUG-4: Audience age range 18–24 is NOT confused with ₹10 lakh budget', async () => {
      await loadFresh(false);
      await submit('Launch sunscreen to 18–24 year olds with a budget of ₹10 lakh.');
      const s = await readState();
      assert.equal(parseINR(s.budget), 1000000, `Expected 1000000, got ${s.budget}`);
      assert.match(s.topic, /Beauty/i, `Expected Beauty & style, got ${s.topic}`);
    });

    console.log(`\n4-Bug Browser Regression (${DIST}): ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exitCode = 1;
  } finally {
    try { ws?.close(); } catch {}
    try { chrome.kill(); } catch {}
    srv.close();
    try { fs.rmSync(prof, { recursive: true, force: true }); } catch {}
  }
})();
