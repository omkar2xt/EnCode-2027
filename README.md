# EnCode-2027

Spend It Right helps brands choose creators within their budget and uses past YouTube data to estimate how many views a post might get.

## Spend It Right — Multi-Client Agency Edition

Campaign planning software for small marketing agencies managing multiple client workspaces, imported creator rosters and fee quotes, stateful draft versions, side-by-side comparisons, approval records, and post-campaign results vs forecast tracking.

### Quick start (Agency server + SQLite persistence)

Requires Node.js **24+** (uses built-in `node:sqlite`; **zero npm install needed**):

```shell
node server.mjs --port 8080
# Open http://127.0.0.1:8080
```

SQLite migrations in `migrations/001_init.sql` run automatically on startup and persist data to `data/agency.db`.

#### Optional server-side AI Agent proxy

API keys stay strictly on the server and only minimal campaign fields are sent to the provider:

```shell
# PowerShell
$env:OPENAI_API_KEY="sk-..."   # optional; defaults to gpt-4o-mini
# or
$env:GEMINI_API_KEY="AIza..."  # optional; defaults to gemini-2.5-flash
node server.mjs --port 8080
```

When no key is set (or the API fails/times out), drafts are preserved and the local deterministic parser + manual controls remain active.

#### Offline static mode (no server)

You can also open `dist/index.html` directly in a browser for single-workspace local planning (`localStorage` persistence; CSV import, multi-client isolation, and SQLite versioning require `node server.mjs`).

### Key features

1. **Plan tab:** Natural-language brief & follow-up interpreter (supports compound edits, Indian INR formats, negations, age-vs-money separation, conflict checks, and `"what if"` previews that leave saved drafts untouched).
2. **Compare tab:** Side-by-side Plan A vs Plan B (active preview or any two saved versions) showing creator swaps, total fees, remaining budget, expected views, summed per-post forecast ranges, and plain-language trade-off summary.
3. **Import CSV tab:** Sample downloadable CSVs (`samples/sample_creators.csv`, `samples/sample_posts.csv`), read-only preview flagging invalid/missing/duplicate rows, preserved `fee_source` & `fee_date`, and strict **no demographic inference from creator names**.
4. **Results & Eval tab:** Record actual spend/views/posts tied to the exact approved version (`CPM`, variance, range check) alongside the held-out **trained model vs recent-average baseline** evaluation table.
5. **Multi-client workspace isolation:** Each client workspace gets a unique server-enforced `X-Workspace-Token`; cross-client reads/edits/approvals return `401`/`403`/`404`.

### Tests & benchmarks

```shell
node tests/regression_4bugs.cjs     # 5/5 browser regressions for the 4 confirmed bugs
node tests/test_suite.cjs           # 52/52 unit, fuzz, and mocked-LLM safety-rail tests
node tests/agent_benchmark.mjs      # Local planner vs optional third-party AI agent
node tests/browser_e2e.cjs          # 13/13 offline static Chrome E2E tests
node tests/agency_e2e.cjs           # 9/9 full multi-client SQLite + Chrome acceptance test
node check.cjs                      # Fast smoke check
python research/train.py            # Reproduce chronological evaluation & 3-way replay
```

See [TEST_REPORT.md](TEST_REPORT.md) for the exact feature status matrix and test outcomes, and [research/EVALUATION.md](research/EVALUATION.md) for the full honest forecasting & replay audit.
