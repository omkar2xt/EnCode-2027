// Exercise the same parser, model snapshot and solver loaded by index.html.
const assert = require('node:assert/strict');
global.window = globalThis;
require('./dist/model.js');
require('./dist/language.js');
require('./dist/planner.js');

const topicList = MODEL.topics;
const creatorIds = MODEL.creators.map(c => c.id);
const scenario = 'We are launching a sunscreen for college students and have ₹10 lakh.';
const parsed = BriefLanguage.localParse(scenario, { hasPlan: false, availableTopics: topicList, availableCreators: creatorIds });
assert.equal(parsed.topic, 'Beauty & style');
assert.equal(BriefLanguage.amount(scenario), 1000000);
assert.equal(BriefLanguage.amount('Cut to ₹6,00,000'), 600000);
assert.equal(BriefLanguage.amount('Cut the budget from ₹10 lakh to ₹6 lakh.'), 600000);
assert.equal(BriefLanguage.amount('Launch sunscreen to 18–24 year olds with a budget of ₹10 lakh.'), 1000000);

const solve = (budget, overrides = [], pinned = []) => SpendPlanner.solve(MODEL.creators, budget, parsed.topic, overrides, pinned);
const plan = solve(1000000);
assert.ok(plan.spend <= 1000000);
assert.equal(plan.spend, plan.picks.reduce((s, c) => s + c.price, 0));
assert.equal(plan.remaining, 1000000 - plan.spend);
assert.equal(plan.views, plan.picks.reduce((s, c) => s + c.median, 0));
assert.ok(solve(600000).spend <= 600000);
assert.equal(solve(0).picks.length, 0);
assert.ok(solve(1000000, [], ['C0799']).picks.some(c => c.id === 'C0799'));
assert.ok(!solve(1000000, ['C1259']).picks.some(c => c.id === 'C1259'));
assert.equal(solve(1, [], ['C0799']), null);
const adjusted = MODEL.creators.map(c => (c.id === 'C0799' ? { ...c, median: 10000000 } : c));
assert.ok(SpendPlanner.solve(adjusted, 1000000, parsed.topic).picks.some(c => c.id === 'C0799'));
assert.equal(new Set(plan.picks.map(c => c.id)).size, plan.picks.length);

console.log(`Passed smoke checks: 10L spend=₹${plan.spend.toLocaleString('en-IN')}, views=${plan.views.toLocaleString('en-IN')}, picks=${plan.picks.map(c => c.id).join(',')}`);
