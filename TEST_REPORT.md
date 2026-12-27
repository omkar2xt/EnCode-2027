# Spend It Right — Agency Upgrade Test Report

## 1. Feature Status Matrix

| Feature | Status | Evidence |
| --- | --- | --- |
| 1. Four confirmed bugs fixed + browser regression tests | **Implemented** | `tests/regression_4bugs.cjs` — **5 / 5 passed** on fixed `dist/` (verified to catch **4 / 5 failures** on original commit `b80ece9`) |
| 2. Stateful campaign planning (`goal`, `audience`, `budget`, constraints, `v1/v2/v3`, approval status, multi-edit, conflict guard, read-only `"what if"` preview) | **Implemented** | `migrations/001_init.sql`, `server.mjs`, `dist/language.js`, `dist/app.js` — verified in `tests/agency_e2e.cjs` |
| 3. Side-by-side comparison screen (creator changes, total fees, remaining budget, expected views, summed ranges, plain-language trade-off) | **Implemented** | Compare tab in `dist/index.html` & `dist/app.js` — visually inspected & verified in `agency_e2e.cjs` (`ACCEPT-7`) |
| 4. Agency CSV import (roster + fee quotes + post history, sample files, preview flagging invalid/missing/duplicate rows, fee source & date preserved, no name-based demographic inference) | **Implemented** | `server/csv.mjs`, `samples/sample_creators.csv`, `samples/sample_posts.csv` — verified in `agency_e2e.cjs` (`ACCEPT-3`), including camelCase name-hint warnings (`DelhiGlowStudio`, `PriyaEveryday`, `TamilTechLab`) |
| 5. Persistent client workspaces, saved campaigns, immutable version history, approval records & cross-client isolation | **Implemented** | SQLite via `node:sqlite`, `X-Workspace-Token` scoping — verified `401` missing token, `403` wrong client route, `404` cross-client read/approve, exact frozen `v2` reopened after refresh & `v3` edit (`ACCEPT-5`, `ACCEPT-8`) |
| 6. Results screen (actual spend/views vs approved forecast, CPM, range check) + trained model vs recent-average evaluation on held-out later posts | **Implemented** | Results & Eval tab + `GET /api/evaluation` — verified 4 held-out slices and persisted actuals (`ACCEPT-9`) |
| 7. Optional server-side third-party AI agent proxy (`OPENAI_API_KEY` / `GEMINI_API_KEY` kept strictly on server, minimal context, fallback preserves draft) | **Partially implemented (live API untested)** | Proxy code, validation rails, audit logging & benchmark harness implemented in `server/ai_agent.mjs` and `tests/agent_benchmark.mjs`. **No live API key** exists in this offline sandbox, so live accuracy/latency/cost benchmark is **Pending** until tested with an API key. Offline deterministic parser remains the default. |

## 2. Exact Test Runs Executed

| Suite | Command | Result | Highlights |
| --- | --- | --- | --- |
| 4-bug browser regression (new) | `node tests/regression_4bugs.cjs` | **5 / 5 passed** | Accidental approval (question & curly `’` negation), reversed exclusion (`Do not include C0799.`), percentage cut (`₹8,00,000`), age vs money (`18–24` vs `₹10L`) |
| 4-bug browser regression (baseline `b80ece9`) | `node tests/regression_4bugs.cjs --dist <old>` | **1 passed, 4 failed** | Confirms suite genuinely catches the original defects |
| Unit / fuzz / mocked LLM suite | `node tests/test_suite.cjs` | **52 / 52 passed** | 8 regressions, 16 INR formats, 5 non-money guards, typos, conflicts, unknown IDs, unsupported topics, 120 randomized fuzz cases, 7 mocked `LanguageModel` safety-rail tests |
| Agent benchmark (local planner) | `node tests/agent_benchmark.mjs` | **10 / 10 (100%)** | Avg latency **7.43 ms**, cost **$0.000000/req**. Third-party live API: **SKIPPED** (no API key configured) |
| Offline static browser E2E | `node tests/browser_e2e.cjs` | **13 / 13 passed** | 0 console errors; mobile 390×844 zero overflow |
| Full multi-client agency acceptance test | `node tests/agency_e2e.cjs` | **9 / 9 passed** | 0 console errors; SQLite server + Chrome DOM end-to-end: create clients → CSV preview & commit → generated-budget campaign → cross-client 401/403/404 → conflict guard → compound `"Cut 20%, keep AG101, show alternative"` preview → Compare screen → Adopt `v2` → Approve `v2` → Edit `v3` draft → Refresh → Reopen exact approved `v2` → Enter actual results & verify CPM/variance/eval table |

## 3. Bugs Caught & Fixed During Upgrade

1. **CamelCase creator names bypassed privacy hint regex (`server/csv.mjs`):** Handles like `DelhiGlowStudio`, `PriyaEveryday`, and `TamilTechLab` did not match `\b` word boundaries. Removed word boundary on distinct city/language/name tokens so the preview warns that demographics are NOT inferred.
2. **Custom imported creator IDs ignored by follow-up parser (`dist/language.js`):** Archive ID regex only matched `C\d+`, ignoring imported agency IDs like `AG104`. Updated `extractCreatorMentions()` to match any ID present in the active workspace's `availableCreators` set.
3. **Live dropdown count stale immediately after CSV commit (`dist/app.js`):** Updated `activeWorkspace.creatorCount` and re-rendered workspace bar inside `renderRosterSummary()`.
4. **Chrome `LanguageModel.availability()` hang (`dist/language.js`):** Wrapped `availability()`, `create()`, and `prompt()` in timeouts with unavailable-status caching.

## 4. Pending External Verification

- **Live third-party AI API benchmark:** Set `OPENAI_API_KEY` or `GEMINI_API_KEY` and run `node tests/agent_benchmark.mjs` to measure real API accuracy, latency (ms), and cost/request before enabling the AI Agent checkbox as default.
- **Native Chrome Gemini Nano weights:** Not installed in the headless test environment; safety rails verified via mocked injection.
