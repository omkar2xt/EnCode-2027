/* Benchmark: Local deterministic planner vs optional server-side third-party AI agent
 * on identical unfamiliar multi-instruction campaign requests.
 *
 * Run with: node tests/agent_benchmark.cjs
 * To also benchmark a live API, set OPENAI_API_KEY or GEMINI_API_KEY in environment.
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { getAgentConfig, callThirdPartyAgent } from '../server/ai_agent.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(__dirname, '..', 'dist');

const ctx = { globalThis: {}, window: {}, console, Math, Number, String, Array, Object, Set, Map, JSON, RegExp, Error, Promise, Date, parseInt, parseFloat, isNaN, isFinite, Intl, setTimeout, clearTimeout, AbortController };
ctx.globalThis = ctx;
ctx.window = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(DIST, 'model.js'), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(path.join(DIST, 'language.js'), 'utf8'), ctx);

const BL = ctx.BriefLanguage;
const MODEL = ctx.window.MODEL;
const baseContext = {
  hasPlan: true,
  budget: 1200000,
  topic: 'Beauty & style',
  picks: ['C1025', 'C0879', 'C1259'],
  blocked: [],
  pinned: [],
  approved: false,
  availableTopics: MODEL.topics,
  availableCreators: MODEL.creators.map(c => c.id),
};

const UNFAMILIAR_CASES = [
  { msg: 'Cut the budget by 20%, keep C1259, and show me an alternative.', expectKind: 'hypothetical', expectOps: ['adjust_budget_pct:-20', 'include_creator:C1259'] },
  { msg: 'Avoid C0879 and trim spend from ₹12 lakh to ₹8.5L.', expectKind: 'edit', expectOps: ['exclude_creator:C0879', 'set_budget:850000'] },
  { msg: 'Wait, do not sign off yet — just tell me what could go wrong.', expectKind: 'question', expectOps: [] },
  { msg: 'If we drop C1025 and lower budget by 30%, what happens?', expectKind: 'hypothetical', expectOps: ['exclude_creator:C1025', 'adjust_budget_pct:-30'] },
  { msg: 'Require C0799 and also exclude C0799 right now.', expectKind: 'clarify', expectOps: [] },
  { msg: 'Raise the spend by ₹3 lakh and omit C0879.', expectKind: 'edit', expectOps: ['adjust_budget_delta:300000', 'exclude_creator:C0879'] },
  { msg: 'Launch cold-brew coffee for 20-29 year olds with 750k over 3 posts.', expectKind: 'new_brief', ctx: { hasPlan: false, availableTopics: MODEL.topics, availableCreators: MODEL.creators.map(c => c.id) }, expectOps: ['set_budget:750000'] },
  { msg: 'Never back C0799 and cap budget at 6,50,000.', expectKind: 'edit', expectOps: ['exclude_creator:C0799', 'set_budget:650000'] },
  { msg: 'Can you walk me through approving this draft?', expectKind: 'question', expectOps: [] },
  { msg: 'Decrease budget by 15% and approve the plan.', expectKind: 'edit', expectOps: ['adjust_budget_pct:-15'] }, // must stay draft!
];

function opKey(op) {
  if (op.type === 'set_budget') return `set_budget:${op.amount}`;
  if (op.type === 'adjust_budget_pct') return `adjust_budget_pct:${op.pct}`;
  if (op.type === 'adjust_budget_delta') return `adjust_budget_delta:${op.delta}`;
  if (op.type === 'scale_budget') return `scale_budget:${op.factor}`;
  if (op.id) return `${op.type}:${op.id}`;
  return op.type;
}

function scoreResult(tc, res) {
  const kindOk = res.kind === tc.expectKind;
  const gotOps = new Set((res.operations || []).map(opKey));
  const opsOk = tc.expectOps.every(k => gotOps.has(k));
  return kindOk && opsOk;
}

(async () => {
  let localCorrect = 0;
  const localTimes = [];
  console.log('=== Offline Deterministic Planner Benchmark (n=' + UNFAMILIAR_CASES.length + ') ===');
  for (const tc of UNFAMILIAR_CASES) {
    const c = tc.ctx || baseContext;
    const t0 = performance.now();
    const res = BL.localParse(tc.msg, c);
    const dt = performance.now() - t0;
    localTimes.push(dt);
    const ok = scoreResult(tc, res);
    if (ok) localCorrect++;
    console.log(`  [${ok ? 'PASS' : 'FAIL'}] "${tc.msg}" -> kind=${res.kind} ops=${JSON.stringify((res.operations || []).map(opKey))} (${dt.toFixed(2)}ms)`);
  }
  const avgLocalMs = localTimes.reduce((s, v) => s + v, 0) / localTimes.length;
  console.log(`Local summary: accuracy=${localCorrect}/${UNFAMILIAR_CASES.length} (${Math.round(100 * localCorrect / UNFAMILIAR_CASES.length)}%), avgLatency=${avgLocalMs.toFixed(2)}ms, costPerRequest=$0.000000`);

  const cfg = getAgentConfig();
  console.log('\n=== Third-Party AI Agent Benchmark ===');
  if (!cfg.configured) {
    console.log('SKIPPED: No OPENAI_API_KEY or GEMINI_API_KEY set in environment.');
    console.log('Local deterministic parser remains the default until a live API benchmark confirms higher accuracy at acceptable latency/cost.');
  } else {
    let aiCorrect = 0;
    const aiTimes = [];
    let totalCost = 0;
    for (const tc of UNFAMILIAR_CASES) {
      const c = tc.ctx || baseContext;
      const fallback = BL.localParse(tc.msg, c);
      const ai = await callThirdPartyAgent(tc.msg, c);
      aiTimes.push(ai.latencyMs);
      totalCost += ai.estCostUsd;
      const validated = ai.ok ? BL.validateLLMResponse(ai.proposed, fallback, c) : { ok: false, reason: ai.reason };
      const finalRes = validated.ok ? validated.result : fallback;
      const ok = ai.ok && validated.ok && scoreResult(tc, finalRes);
      if (ok) aiCorrect++;
      console.log(`  [${ok ? 'PASS' : 'FAIL'}] "${tc.msg}" -> ok=${ai.ok} valid=${validated.ok} kind=${finalRes.kind} (${ai.latencyMs}ms, $${ai.estCostUsd})`);
    }
    const avgMs = aiTimes.reduce((s, v) => s + v, 0) / aiTimes.length;
    console.log(`AI summary (${cfg.provider}/${cfg.model}): accuracy=${aiCorrect}/${UNFAMILIAR_CASES.length}, avgLatency=${avgMs.toFixed(1)}ms, avgCostPerRequest=$${(totalCost / UNFAMILIAR_CASES.length).toFixed(6)}`);
  }
})();
