/* Comprehensive unit, regression, Indian-format, conflict, fuzz, and LLM-path test suite.
 * Run with: node tests/test_suite.cjs
 */
'use strict';
const assert = require('node:assert/strict');
global.window = globalThis;
require('../dist/model.js');
require('../dist/language.js');
require('../dist/planner.js');

const pool = MODEL.creators;
const topicList = MODEL.topics;
const creatorIds = pool.map(c => c.id);
const BL = BriefLanguage;
const P = SpendPlanner;

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
  } catch (err) {
    failed++;
    failures.push({ name, error: err.message });
    console.error(`FAIL: ${name}\n  -> ${err.message}`);
  }
}

function makeFreshDraft(budget = 1000000, topic = 'Beauty & style') {
  return {
    goal: 'We are launching a sunscreen for college students and have ₹10 lakh.',
    budget,
    topic,
    blocked: [],
    pinned: [],
    approved: false,
  };
}

function makeContext(state) {
  if (!state) {
    return { hasPlan: false, availableTopics: topicList, availableCreators: creatorIds };
  }
  const cur = P.solve(pool, state.budget, state.topic, state.blocked, state.pinned);
  return {
    hasPlan: true,
    budget: state.budget,
    topic: state.topic,
    picks: cur ? cur.picks.map(c => c.id) : [],
    blocked: state.blocked,
    pinned: state.pinned,
    approved: state.approved,
    availableTopics: topicList,
    availableCreators: creatorIds,
  };
}

function applyBudgetOp(budget, op) {
  if (op.type === 'set_budget') return op.amount;
  if (op.type === 'scale_budget') return Math.floor(budget * op.factor);
  if (op.type === 'adjust_budget_pct') return Math.max(0, Math.round(budget * (1 + op.pct / 100)));
  if (op.type === 'adjust_budget_delta') return budget + op.delta;
  return budget;
}

function applyOperationsToState(state, ops) {
  const next = { ...state, blocked: [...state.blocked], pinned: [...state.pinned], approved: false };
  for (const op of ops) {
    if (op.type === 'exclude_creator') {
      next.pinned = next.pinned.filter(id => id !== op.id);
      if (!next.blocked.includes(op.id)) next.blocked.push(op.id);
    } else if (op.type === 'include_creator') {
      next.blocked = next.blocked.filter(id => id !== op.id);
      if (!next.pinned.includes(op.id)) next.pinned.push(op.id);
    } else if (op.type === 'unexclude_creator') {
      next.blocked = next.blocked.filter(id => id !== op.id);
    } else if (op.type === 'unpin_creator') {
      next.pinned = next.pinned.filter(id => id !== op.id);
    } else if (['set_budget', 'scale_budget', 'adjust_budget_pct', 'adjust_budget_delta'].includes(op.type)) {
      next.budget = applyBudgetOp(next.budget, op);
    } else if (op.type === 'set_topic') {
      next.topic = op.topic;
    } else if (op.type === 'reset_filters') {
      next.blocked = [];
      next.pinned = [];
    }
  }
  const solved = P.solve(pool, next.budget, next.topic, next.blocked, next.pinned);
  return { next, solved };
}

function assertInvariants(state, solved, label) {
  assert.ok(solved, `${label}: solver returned null`);
  const feeSum = solved.picks.reduce((s, c) => s + c.price, 0);
  assert.equal(solved.spend, feeSum, `${label}: spend != sum(fees)`);
  assert.ok(solved.spend <= state.budget, `${label}: spend ${solved.spend} > budget ${state.budget}`);
  assert.equal(solved.remaining, state.budget - solved.spend, `${label}: remaining mismatch`);
  for (const b of state.blocked) {
    assert.ok(!solved.picks.some(c => c.id === b), `${label}: blocked creator ${b} appeared in picks`);
  }
  assert.equal(new Set(solved.picks.map(c => c.id)).size, solved.picks.length, `${label}: duplicate creator`);
}

(async () => {
  // === SECTION 1: ALL 8 REQUIRED REGRESSION CASES ===
  await test('REG-1: Can you explain how I approve the plan? stays in draft', () => {
    const draft = makeFreshDraft();
    const res = BL.localParse('Can you explain how I approve the plan?', makeContext(draft));
    assert.equal(res.kind, 'question');
    assert.equal(res.questionType, 'how_to_approve');
    assert.equal(res.operations.length, 0);
  });

  await test("REG-2: Don’t approve this plan yet. (curly apostrophe) stays in draft", () => {
    const draft = makeFreshDraft();
    const res = BL.localParse('Don’t approve this plan yet.', makeContext(draft));
    assert.equal(res.kind, 'question');
    assert.equal(res.entities.negatedApprove, true);
    assert.equal(res.operations.length, 0);
  });

  await test('REG-3: Do not include C0799. excludes C0799 and never pins/buys it', () => {
    const draft = makeFreshDraft();
    const res = BL.localParse('Do not include C0799.', makeContext(draft));
    assert.equal(res.kind, 'edit');
    assert.deepEqual(res.operations, [{ type: 'exclude_creator', id: 'C0799' }]);
    const { next, solved } = applyOperationsToState(draft, res.operations);
    assert.ok(next.blocked.includes('C0799'));
    assert.ok(!next.pinned.includes('C0799'));
    assertInvariants(next, solved, 'REG-3');
  });

  await test('REG-4: Cut the budget by 20%. -> ₹8,00,000', () => {
    const draft = makeFreshDraft();
    const res = BL.localParse('Cut the budget by 20%.', makeContext(draft));
    assert.equal(res.kind, 'edit');
    const { next, solved } = applyOperationsToState(draft, res.operations);
    assert.equal(next.budget, 800000);
    assertInvariants(next, solved, 'REG-4');
  });

  await test('REG-5: Cut the budget from ₹10 lakh to ₹6 lakh. -> ₹6,00,000', () => {
    const draft = makeFreshDraft();
    const res = BL.localParse('Cut the budget from ₹10 lakh to ₹6 lakh.', makeContext(draft));
    assert.equal(res.kind, 'edit');
    const { next, solved } = applyOperationsToState(draft, res.operations);
    assert.equal(next.budget, 600000);
    assertInvariants(next, solved, 'REG-5');
  });

  await test('REG-6: Exclude C1259 and cut the budget to ₹6 lakh. -> both applied, spend <= 6L', () => {
    const draft = makeFreshDraft();
    const res = BL.localParse('Exclude C1259 and cut the budget to ₹6 lakh.', makeContext(draft));
    assert.equal(res.kind, 'edit');
    const { next, solved } = applyOperationsToState(draft, res.operations);
    assert.ok(next.blocked.includes('C1259'));
    assert.equal(next.budget, 600000);
    assertInvariants(next, solved, 'REG-6');
  });

  await test('REG-7: New brief 18–24 year olds + ₹10 lakh separates age and budget & matches Beauty & style', () => {
    const res = BL.localParse('Launch sunscreen to 18–24 year olds with a budget of ₹10 lakh.', makeContext(null));
    assert.equal(res.kind, 'new_brief');
    assert.equal(res.topic, 'Beauty & style');
    assert.deepEqual(res.operations.find(o => o.type === 'set_budget').amount, 1000000);
    assert.equal(res.entities.ageRange.min, 18);
    assert.equal(res.entities.ageRange.max, 24);
    assert.ok(res.entities.audienceNote && /no viewer age/i.test(res.entities.audienceNote));
  });

  await test('REG-8: What if we cut the budget in half? is hypothetical (draft unchanged)', () => {
    const draft = makeFreshDraft();
    const res = BL.localParse('What if we cut the budget in half?', makeContext(draft));
    assert.equal(res.kind, 'hypothetical');
    assert.equal(res.operations.length, 1);
    assert.equal(res.operations[0].type, 'scale_budget');
    assert.equal(res.operations[0].factor, 0.5);
    assert.equal(draft.budget, 1000000);
  });

  // === SECTION 2: INDIAN CURRENCY & ENTITY SEPARATION ===
  const amountCases = [
    ['Set budget to ₹6L', 600000],
    ['Set budget to 6 lakh', 600000],
    ['Make the budget 6,00,000', 600000],
    ['Cap spend at 600k', 600000],
    ['Budget is Rs. 8,50,000', 850000],
    ['INR 4.5 lacs', 450000],
    ['Budget of ₹1.5 crore', 15000000],
    ['Only 1.2cr available', 12000000],
    ['Set budget to half a lakh', 50000],
    ['Cut budget to ten lakh', 1000000],
    ['Budget is ₹0', 0],
    ['Zero budget', 0],
    ['Change budget to ₹7.5L from ₹10L', 750000],
    ['Launch headphones for 25-34 year olds in June 2026 with 3 posts and ₹12L', 1200000],
    ['Launch course for ages 18 to 22 over 4 weeks with 2 creators, budget 600k', 600000],
    ['3 videos with budget ₹50,000', 50000],
  ];
  for (const [text, expected] of amountCases) {
    await test(`AMOUNT: "${text}" -> ${expected}`, () => {
      assert.equal(BL.amount(text), expected);
    });
  }

  // Ensure non-money numbers NEVER become budgets!
  const nonMoneyCases = [
    'Target 18-24 year olds for 3 posts over 4 weeks',
    'Cut the budget by 20%',
    'Launch on 15 June 2018 with 2 creators',
    'Why not C0799?',
    'Exclude C1259',
  ];
  for (const text of nonMoneyCases) {
    await test(`NO-MONEY: "${text}" -> null`, () => {
      assert.equal(BL.amount(text), null);
    });
  }

  // === SECTION 3: REORDERING, TYPOS, NEGATION, CONFLICTS, EDGE CASES ===
  await test('ORDER: Reversed compound request matches forward order', () => {
    const draft = makeFreshDraft();
    const r1 = BL.localParse('Exclude C1259 and cut the budget to ₹6 lakh.', makeContext(draft));
    const r2 = BL.localParse('Cut the budget to ₹6L, and also exclude C1259.', makeContext(draft));
    const s1 = applyOperationsToState(draft, r1.operations);
    const s2 = applyOperationsToState(draft, r2.operations);
    assert.equal(s1.next.budget, s2.next.budget);
    assert.deepEqual(s1.next.blocked, s2.next.blocked);
    assert.deepEqual(s1.solved.picks.map(c => c.id), s2.solved.picks.map(c => c.id));
  });

  await test('TYPOS: Handles misspelled sunscreen, budget, exclude, lakh, percentage', () => {
    const b = BL.localParse('Luanch suncreen for 18-24 year olds, buget ₹10 lahk', makeContext(null));
    assert.equal(b.kind, 'new_brief');
    assert.equal(b.topic, 'Beauty & style');
    assert.equal(b.operations.find(o => o.type === 'set_budget').amount, 1000000);

    const draft = makeFreshDraft();
    const e = BL.localParse('Exlcude C1259 and redcue buget by 25 percnt', makeContext(draft));
    assert.equal(e.kind, 'edit');
    const { next, solved } = applyOperationsToState(draft, e.operations);
    assert.ok(next.blocked.includes('C1259'));
    assert.equal(next.budget, 750000);
    assertInvariants(next, solved, 'TYPOS');
  });

  await test('CONFLICT: Include AND exclude same creator -> clarify & preserve draft', () => {
    const draft = makeFreshDraft();
    const res = BL.localParse('Include C0799 and exclude C0799', makeContext(draft));
    assert.equal(res.kind, 'clarify');
    assert.ok(res.issues.some(i => i.code === 'creator_conflict'));
    assert.ok(res.clarificationQuestion.includes('C0799'));
  });

  await test('CONFLICT: Two conflicting target budgets -> clarify & preserve draft', () => {
    const draft = makeFreshDraft();
    const res = BL.localParse('Cut the budget to ₹6L and set budget to ₹8L', makeContext(draft));
    assert.equal(res.kind, 'clarify');
    assert.ok(res.issues.some(i => i.code === 'budget_conflict'));
  });

  await test('UNKNOWN: Unknown creator C9999 -> clarify with available IDs', () => {
    const draft = makeFreshDraft();
    const res = BL.localParse('Exclude C9999 and cut to ₹6L', makeContext(draft));
    assert.equal(res.kind, 'clarify');
    assert.ok(res.issues.some(i => i.code === 'unknown_creator'));
  });

  await test('MULTI-CREATOR: Exclude C1259 and C0799 excludes BOTH', () => {
    const draft = makeFreshDraft();
    const res = BL.localParse('Do not include C1259 or C0799', makeContext(draft));
    assert.equal(res.kind, 'edit');
    const { next, solved } = applyOperationsToState(draft, res.operations);
    assert.ok(next.blocked.includes('C1259'));
    assert.ok(next.blocked.includes('C0799'));
    assertInvariants(next, solved, 'MULTI-CREATOR');
  });

  await test('UNSUPPORTED-TOPIC: Food snack bar maps to closest match with explicit note', () => {
    const res = BL.localParse('Launch a vegan snack bar with ₹8L', makeContext(null));
    assert.equal(res.kind, 'new_brief');
    assert.ok(topicList.includes(res.topic), 'Mapped topic must be supported');
    assert.equal(res.entities.topicInfo.exact, false);
    assert.ok(res.entities.topicInfo.note && res.entities.topicInfo.note.length > 20);
  });

  await test('UNSUPPORTED-TOPIC-TRAVEL: Travel luggage brief explains missing Travel category', () => {
    const res = BL.localParse('Launch backpacking luggage for holidays, budget ₹9L', makeContext(null));
    assert.equal(res.kind, 'new_brief');
    assert.ok(topicList.includes(res.topic));
    assert.equal(res.entities.topicInfo.exact, false);
    assert.ok(res.entities.topicInfo.note && /Travel/i.test(res.entities.topicInfo.note));
  });

  await test('ZERO-BUDGET: Setting budget to ₹0 yields 0 picks and spend 0', () => {
    const draft = makeFreshDraft();
    const res = BL.localParse('Set budget to ₹0', makeContext(draft));
    assert.equal(res.kind, 'edit');
    const { next, solved } = applyOperationsToState(draft, res.operations);
    assert.equal(next.budget, 0);
    assert.equal(solved.picks.length, 0);
    assertInvariants(next, solved, 'ZERO-BUDGET');
  });

  await test('INSUFFICIENT-PIN: Pinning C0799 at ₹1L is infeasible (solver returns null)', () => {
    const draft = makeFreshDraft();
    const res = BL.localParse('Include C0799 and cut budget to ₹1 lakh', makeContext(draft));
    assert.equal(res.kind, 'edit');
    const { solved } = applyOperationsToState(draft, res.operations);
    assert.equal(solved, null);
  });

  await test('COMPOUND-EDIT-APPROVE: Exclude C1259 and approve stays in draft', () => {
    const draft = makeFreshDraft();
    const res = BL.localParse('Exclude C1259 and approve the plan', makeContext(draft));
    assert.equal(res.kind, 'edit');
    assert.ok(res.noteAfterEdit && /draft/i.test(res.noteAfterEdit));
    const { next, solved } = applyOperationsToState(draft, res.operations);
    assert.equal(next.approved, false);
    assertInvariants(next, solved, 'COMPOUND-EDIT-APPROVE');
  });

  await test('EXPLICIT-APPROVE: Explicit approval command approves', () => {
    const draft = makeFreshDraft();
    const res = BL.localParse('Looks good, approve this plan.', makeContext(draft));
    assert.equal(res.kind, 'approve');
  });

  await test('VAGUE-BRIEF: Vague brief with no topic asks one focused question', () => {
    const res = BL.localParse('Help me plan my campaign with ₹10 lakh', makeContext(null));
    assert.equal(res.kind, 'clarify');
    assert.ok(res.clarificationQuestion);
  });

  await test('HYPOTHETICAL-COMPOUND: What if we exclude C1259 and cut budget to 600k? stays hypothetical', () => {
    const draft = makeFreshDraft();
    const res = BL.localParse('What if we exclude C1259 and cut budget to 600k?', makeContext(draft));
    assert.equal(res.kind, 'hypothetical');
    assert.ok(res.operations.some(o => o.type === 'exclude_creator' && o.id === 'C1259'));
    assert.ok(res.operations.some(o => o.type === 'set_budget' && o.amount === 600000));
  });

  await test('NEGATED-EXCLUDE: Do not exclude C1259 -> unexclude_creator', () => {
    const draft = { ...makeFreshDraft(), blocked: ['C1259'] };
    const res = BL.localParse("Don't exclude C1259", makeContext(draft));
    assert.equal(res.kind, 'edit');
    assert.deepEqual(res.operations, [{ type: 'unexclude_creator', id: 'C1259' }]);
  });

  // === SECTION 4: RANDOMIZED / PROPERTY-BASED FUZZ TESTS (120 cases) ===
  await test('FUZZ: 120 randomized amounts, percentages, creators, and instruction orders', () => {
    let seed = 20261225;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let i = 0; i < 120; i++) {
      const startLakh = 5 + Math.floor(rand() * 20); // 5..24 lakh
      const startBudget = startLakh * 100000;
      const draft = makeFreshDraft(startBudget, topicList[Math.floor(rand() * topicList.length)]);
      const creator = creatorIds[Math.floor(rand() * creatorIds.length)];
      const mode = i % 4;
      if (mode === 0) {
        // Cut by random % (5..70%)
        const pct = 5 + Math.floor(rand() * 66);
        const msg = `Cut the budget by ${pct}%`;
        const res = BL.localParse(msg, makeContext(draft));
        assert.equal(res.kind, 'edit', `fuzz pct failed for "${msg}"`);
        const { next, solved } = applyOperationsToState(draft, res.operations);
        assert.equal(next.budget, Math.round(startBudget * (1 - pct / 100)));
        assertInvariants(next, solved, msg);
      } else if (mode === 1) {
        // From X to Y in varied Indian formats
        const targetK = 100 + Math.floor(rand() * 1900); // 100k..1999k
        const target = targetK * 1000;
        const fmt = rand() < 0.33 ? `₹${(target / 1e5).toFixed(2)}L` : rand() < 0.66 ? `${target.toLocaleString('en-IN')}` : `${targetK}k`;
        const msg = rand() < 0.5
          ? `Exclude ${creator} and cut budget from ₹${startLakh} lakh to ${fmt}`
          : `Change budget to ${fmt} from ₹${startLakh} lakh, and do not include ${creator}`;
        const res = BL.localParse(msg, makeContext(draft));
        assert.equal(res.kind, 'edit', `fuzz compound failed for "${msg}"`);
        const { next, solved } = applyOperationsToState(draft, res.operations);
        assert.equal(next.budget, target);
        assert.ok(next.blocked.includes(creator));
        assertInvariants(next, solved, msg);
      } else if (mode === 2) {
        // Increase by delta in lakhs/k
        const deltaL = 1 + Math.floor(rand() * 8);
        const msg = `Increase the budget by ₹${deltaL} lakh`;
        const res = BL.localParse(msg, makeContext(draft));
        assert.equal(res.kind, 'edit', `fuzz increase failed for "${msg}"`);
        const { next, solved } = applyOperationsToState(draft, res.operations);
        assert.equal(next.budget, startBudget + deltaL * 100000);
        assertInvariants(next, solved, msg);
      } else {
        // Random new brief with age range (must NEVER corrupt budget!)
        const a1 = 16 + Math.floor(rand() * 20);
        const a2 = a1 + 5 + Math.floor(rand() * 10);
        const bL = 3 + Math.floor(rand() * 25);
        const msg = `Launch smartphone for ${a1}–${a2} year olds with a budget of ₹${bL} lakh`;
        const res = BL.localParse(msg, makeContext(null));
        assert.equal(res.kind, 'new_brief', `fuzz brief failed for "${msg}"`);
        assert.equal(res.operations.find(o => o.type === 'set_budget').amount, bL * 100000);
        assert.equal(res.entities.ageRange.min, a1);
        assert.equal(res.entities.ageRange.max, a2);
      }
    }
  });

  // === SECTION 5: LLM PATH & SAFETY RAIL TESTS (mocked Browser LanguageModel) ===
  function mockLM(responseObj, opts = {}) {
    return {
      async availability() { return opts.availability || 'available'; },
      async create() {
        return {
          async prompt() {
            if (opts.throwErr) throw new Error(opts.throwErr);
            return typeof responseObj === 'string' ? responseObj : JSON.stringify(responseObj);
          },
          destroy() {},
        };
      },
    };
  }

  await test('LLM-NORMAL: Structured LLM response accepted and validated', async () => {
    const draft = makeFreshDraft();
    const lm = mockLM({
      kind: 'edit',
      topic: 'Beauty & style',
      questionType: null,
      questionCreators: [],
      operations: [{ type: 'exclude_creator', id: 'C1259' }, { type: 'set_budget', amount: 600000 }],
      clarificationQuestion: null,
      summary: 'Exclude C1259 and set budget to 6 lakh.',
    });
    const res = await BL.interpretWithContext('Exclude C1259 and cut the budget to ₹6 lakh.', makeContext(draft), lm);
    assert.equal(res.llmUsed, true);
    assert.equal(res.kind, 'edit');
    assert.equal(res.operations.length, 2);
  });

  await test('LLM-SAFETY-APPROVE: Blocks LLM trying to approve on "Don’t approve"', async () => {
    const draft = makeFreshDraft();
    const lm = mockLM({ kind: 'approve', topic: 'Beauty & style', operations: [] });
    const res = await BL.interpretWithContext('Don’t approve this plan yet.', makeContext(draft), lm);
    assert.equal(res.llmUsed, false);
    assert.equal(res.kind, 'question');
    assert.ok(res.llmFallbackReason.includes('Blocked unsafe approval'));
  });

  await test('LLM-SAFETY-NEGATION: Blocks LLM flipping "Do not include C0799" to include', async () => {
    const draft = makeFreshDraft();
    const lm = mockLM({ kind: 'edit', operations: [{ type: 'include_creator', id: 'C0799' }] });
    const res = await BL.interpretWithContext('Do not include C0799.', makeContext(draft), lm);
    assert.equal(res.llmUsed, false);
    assert.deepEqual(res.operations, [{ type: 'exclude_creator', id: 'C0799' }]);
    assert.ok(res.llmFallbackReason.includes('negation reversal'));
  });

  await test('LLM-SAFETY-HALLUCINATION: Rejects ungrounded LLM budget amount', async () => {
    const draft = makeFreshDraft();
    const lm = mockLM({ kind: 'edit', operations: [{ type: 'set_budget', amount: 9999999 }] });
    const res = await BL.interpretWithContext('Cut the budget to ₹6 lakh.', makeContext(draft), lm);
    assert.equal(res.llmUsed, false);
    assert.equal(res.operations[0].amount, 600000);
    assert.ok(res.llmFallbackReason.includes('Ungrounded'));
  });

  await test('LLM-SAFETY-UNKNOWN-ID: Rejects unknown creator ID from LLM', async () => {
    const draft = makeFreshDraft();
    const lm = mockLM({ kind: 'edit', operations: [{ type: 'exclude_creator', id: 'C8888' }] });
    const res = await BL.interpretWithContext('Exclude C1259', makeContext(draft), lm);
    assert.equal(res.llmUsed, false);
    assert.equal(res.operations[0].id, 'C1259');
  });

  await test('LLM-SAFETY-HYPOTHETICAL: Blocks LLM mutating a "What if" question', async () => {
    const draft = makeFreshDraft();
    const lm = mockLM({ kind: 'edit', operations: [{ type: 'scale_budget', factor: 0.5 }] });
    const res = await BL.interpretWithContext('What if we cut the budget in half?', makeContext(draft), lm);
    assert.equal(res.llmUsed, false);
    assert.equal(res.kind, 'hypothetical');
  });

  await test('LLM-FALLBACK-ERROR: Malformed JSON / thrown error falls back cleanly', async () => {
    const draft = makeFreshDraft();
    const r1 = await BL.interpretWithContext('Cut the budget by 20%.', makeContext(draft), mockLM('not json {{{'));
    assert.equal(r1.llmUsed, false);
    assert.equal(r1.kind, 'edit');
    const r2 = await BL.interpretWithContext('Cut the budget by 20%.', makeContext(draft), mockLM(null, { throwErr: 'timeout' }));
    assert.equal(r2.llmUsed, false);
    assert.equal(r2.kind, 'edit');
    const r3 = await BL.interpretWithContext('Cut the budget by 20%.', makeContext(draft), mockLM(null, { availability: 'unavailable' }));
    assert.equal(r3.llmUsed, false);
    assert.equal(r3.kind, 'edit');
  });

  console.log(`\nTest Suite Complete: ${passed} passed, ${failed} failed (total ${passed + failed})`);
  if (failures.length) process.exit(1);
})();
