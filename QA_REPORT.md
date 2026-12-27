# Spend It Right — QA & Regression Report

## 1. Reproduced Baseline Failures (Before Fix)

Each case started from a fresh ₹10,00,000 draft (`Beauty & style`, `C1259, C1025, C0879`, spend ₹7,90,000):

| # | Input | Expected | Original Actual Result (Bug) | Root Cause | Fix |
| --- | --- | --- | --- | --- | --- |
| 1 | `Can you explain how I approve the plan?` | Explain how; stay in draft | **Approved plan** (`approved: true`) | Unchecked keyword regex matched `approve` in a question | Syntactic question/negation/conditional checks before approval |
| 2 | `Don’t approve this plan yet.` | Stay in draft | **Approved plan** (`approved: true`) | Curly apostrophe `’` (U+2019) broke ASCII `don't` regex | Unicode normalization (`’→'`, `–→-`) + expanded negation patterns |
| 3 | `Do not include C0799.` | Exclude C0799; never pin or buy | **Pinned & purchased C0799** (spend ₹9.80L) | `include` regex fired before checking `do not` negation | Negation-first creator verb parser (`do not include` → `exclude_creator`) |
| 4 | `Cut the budget by 20%.` | New budget **₹8,00,000** | Subtracted **₹20** → **₹9,99,980** | `amount()` matched `\bby 20` and ignored `%` | Dedicated percentage parser & span masking (`%` boundary fix) |
| 5 | `Cut the budget from ₹10 lakh to ₹6 lakh.` | New budget **₹6,00,000** | Kept **₹10,00,000** | `amount()` returned the first match (`₹10 lakh`), ignoring `to ₹6 lakh` | Preposition-aware token extraction (`from X to Y` → target `Y`) |
| 6 | `Exclude C1259 and cut the budget to ₹6 lakh.` | Both applied; spend ≤ ₹6,00,000 | Only excluded `C1259`; budget stayed **₹10L**, spend **₹8.70L** | Single-intent classifier dropped second directive | Multi-clause splitter returning validated atomic `operations[]` list |
| 7 | New brief: `Launch sunscreen to 18–24 year olds with a budget of ₹10 lakh.` | Separate age & budget (₹10L); supported topic + demographic caveat | Budget = **₹18**, Topic = **Food** | `\bto 18` matched age range; word `"launch"` biased Naive Bayes to `Food` | Mask ages/dates/counts/pcts before money parser; clean domain lexicon |
| 8 | `What if we cut the budget in half?` | Labeled alternative; draft unchanged | Mutated live draft to **₹5,00,000** | No hypothetical mode separated preview from commit | `hypothetical` kind renders read-only side-by-side card + Adopt/Dismiss |
| 9 | First submit in real Chrome (`LanguageModel` present) | Respond cleanly via fallback if no model is ready | **Hung indefinitely** on `LanguageModel.availability()` | `availability()` was awaited outside the timeout wrapper | Added `withTimeout` around `availability()`, `create()`, and `prompt()`, plus unavailable-status caching |

## 2. Automated Test Coverage

| Suite | Command | Result | What It Verifies |
| --- | --- | --- | --- |
| Smoke check | `node check.cjs` | Passed | Snapshot math, knapsack budget/uniqueness, sensitivity, pins/exclusions |
| Unit / regression / fuzz / LLM | `node tests/test_suite.cjs` | **52 / 52 passed** | All 8 regression cases, 16 INR amount formats, 5 non-money guard tests, reversed instruction order, typos, multi-creator lists, conflicts, unknown IDs, unsupported topics (`Food`, `Travel`), zero/insufficient budgets, compound edit+approve, **120 randomized fuzz cases**, and **7 mocked Browser `LanguageModel` + safety-rail tests** |
| Real browser E2E (Headless Chrome CDP) | `node tests/browser_e2e.cjs` | **13 / 13 passed (0 console errors)** | Fresh sessions, all 8 regression cases via real DOM form submits, conflict draft preservation, explicit approval, page refresh persistence, edit-after-approval returning to draft, re-approval, hypothetical Adopt flow, vague/unsupported/zero briefs, Method & data modal, constraint pill removal, 390×844 mobile viewport overflow check |

## 3. Paths Not Directly Exercised

- **Native installed Chrome Gemini Nano (`window.LanguageModel`):** The headless Chrome build used in this test environment does not ship with an on-device downloaded generative model (`globalThis.LanguageModel` is unavailable). The full LLM structured prompt, JSON validation, safety rails (negation/approval/hallucination/unknown-ID/hypothetical blocking), and error/timeout fallback paths were verified via mocked `LanguageModel` injection in `tests/test_suite.cjs`.
- **Signed-out external publishing:** GitHub CLI (`gh`) and ChatGPT Sites publishing credentials are not present in this environment. See `START-HERE.txt` for exact pending publication commands.
