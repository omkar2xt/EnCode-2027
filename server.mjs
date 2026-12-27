/* Spend It Right — Multi-Client Agency Server (Zero external dependencies, Node 24 + SQLite)
 *
 * Run with: node server.mjs [--port 8080] [--db data/agency.db]
 * Optional server-side AI agent: set OPENAI_API_KEY or GEMINI_API_KEY in environment.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  SOURCE_ROOT,
  openDatabase,
  loadBaseModel,
  loadPlanner,
  ensureDefaultWorkspace,
  seedCreatorsFromBaseModel,
  getClientByToken,
  listClientCreators,
  computePlanSnapshot,
  getCampaignForClient,
  newId,
  newToken,
  nowIso,
} from './server/db.mjs';
import { parseCsv, previewRosterImport, previewPostsImport } from './server/csv.mjs';
import { getAgentConfig, callThirdPartyAgent } from './server/ai_agent.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.join(SOURCE_ROOT, 'dist');
const RESEARCH_DIR = path.join(SOURCE_ROOT, 'research');
const SAMPLES_DIR = path.join(SOURCE_ROOT, 'samples');

function loadLanguage() {
  const code = fs.readFileSync(path.join(DIST_DIR, 'language.js'), 'utf8');
  const ctx = { globalThis: {}, console, Math, Number, String, Array, Object, Set, Map, JSON, RegExp, Error, Promise, Date, parseInt, parseFloat, isNaN, isFinite, Intl, setTimeout, clearTimeout, AbortController };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return ctx.BriefLanguage;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

function applyBudgetOp(budget, op) {
  if (op.type === 'set_budget') return op.amount;
  if (op.type === 'scale_budget') return Math.floor(budget * op.factor);
  if (op.type === 'adjust_budget_pct') return Math.max(0, Math.round(budget * (1 + op.pct / 100)));
  if (op.type === 'adjust_budget_delta') return budget + op.delta;
  return budget;
}

function computeHeldoutEvaluation(baseModel) {
  const csvPath = path.join(RESEARCH_DIR, 'heldout_predictions.csv');
  const rows = [];
  if (fs.existsSync(csvPath)) {
    const parsed = parseCsv(fs.readFileSync(csvPath, 'utf8'));
    for (const r of parsed.records) {
      const actual = Number(r.actual);
      const predicted = Number(r.predicted);
      const low = Number(r.low);
      const high = Number(r.high);
      const recent = Number(r.recent);
      if ([actual, predicted, low, high, recent].every(Number.isFinite)) {
        rows.push({ actual, predicted, low, high, recent, topic: r.topic });
      }
    }
  }
  const avg = arr => arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : 0;
  const median = arr => {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  };
  const summarize = subset => {
    if (!subset.length) return { count: 0, modelMAE: 0, recentMAE: 0, modelMedAE: 0, recentMedAE: 0, modelLogMAE: 0, recentLogMAE: 0, coverage: 0, winner: 'tie' };
    const mErr = subset.map(r => Math.abs(r.predicted - r.actual));
    const rErr = subset.map(r => Math.abs(r.recent - r.actual));
    const mLog = subset.map(r => Math.abs(Math.log1p(Math.max(0, r.predicted)) - Math.log1p(Math.max(0, r.actual))));
    const rLog = subset.map(r => Math.abs(Math.log1p(Math.max(0, r.recent)) - Math.log1p(Math.max(0, r.actual))));
    const cov = subset.filter(r => r.low <= r.actual && r.actual <= r.high).length / subset.length;
    const mMae = Math.round(avg(mErr));
    const rMae = Math.round(avg(rErr));
    return {
      count: subset.length,
      modelMAE: mMae,
      recentMAE: rMae,
      modelMedAE: Math.round(median(mErr)),
      recentMedAE: Math.round(median(rErr)),
      modelLogMAE: Number(avg(mLog).toFixed(4)),
      recentLogMAE: Number(avg(rLog).toFixed(4)),
      coverage: Number(cov.toFixed(4)),
      winner: mMae < rMae ? 'Trained model' : rMae < mMae ? 'Recent average' : 'Tie',
    };
  };

  const sortedActual = rows.map(r => r.actual).sort((a, b) => a - b);
  const p50 = sortedActual[Math.floor(sortedActual.length * 0.5)] || 0;
  const p90 = sortedActual[Math.floor(sortedActual.length * 0.9)] || 0;

  return {
    metrics: baseModel.metrics,
    heldout: {
      overall: summarize(rows),
      bottom50: summarize(rows.filter(r => r.actual <= p50)),
      middle40: summarize(rows.filter(r => r.actual > p50 && r.actual < p90)),
      top10Viral: summarize(rows.filter(r => r.actual >= p90)),
    },
    plainSummary: 'On typical posts (bottom 90% of actual views, median absolute error, and log-MAE), the trained HGB quantile=0.5 model beats the recent 5-post average. On overall linear MAE, the recent average wins slightly because right-skewed viral top-10% posts pull the arithmetic mean higher than the conditional median (Jensen’s inequality).',
  };
}

export function createAgencyServer({ dbPath, baseModel, planner, language } = {}) {
  const model = baseModel || loadBaseModel();
  const P = planner || loadPlanner();
  const BL = language || loadLanguage();
  const db = openDatabase(dbPath);
  const defaultClient = ensureDefaultWorkspace(db, model);
  const evalCache = computeHeldoutEvaluation(model);

  const topicMedians = {};
  for (const t of model.topics) {
    const vals = model.creators.filter(c => c.topic === t).map(c => c.median).sort((a, b) => a - b);
    topicMedians[t] = vals.length ? vals[Math.floor(vals.length / 2)] : 300000;
  }

  function requireClient(req, res) {
    const headerTok = req.headers['x-workspace-token'] || (String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim());
    const client = getClientByToken(db, headerTok);
    if (!client) {
      sendJson(res, 401, { error: 'Valid X-Workspace-Token header is required for workspace access.' });
      return null;
    }
    return client;
  }

  function handleStatic(req, res, urlPath) {
    if (urlPath.startsWith('/samples/')) {
      const safe = path.basename(urlPath);
      const full = path.join(SAMPLES_DIR, safe);
      if (!fs.existsSync(full)) { sendJson(res, 404, { error: 'Sample not found' }); return; }
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${safe}"` });
      fs.createReadStream(full).pipe(res);
      return;
    }
    const file = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const full = path.join(DIST_DIR, file);
    if (!full.startsWith(DIST_DIR) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
    fs.createReadStream(full).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', 'http://localhost');
    const urlPath = urlObj.pathname;
    const method = req.method || 'GET';

    try {
      // === PUBLIC HEALTH / CONFIG ===
      if (method === 'GET' && urlPath === '/api/health') {
        const agent = getAgentConfig();
        return sendJson(res, 200, { ok: true, serverPersistence: true, aiAgent: { configured: agent.configured, provider: agent.provider, model: agent.model } });
      }

      if (method === 'GET' && urlPath === '/api/evaluation') {
        return sendJson(res, 200, evalCache);
      }

      // === WORKSPACE MANAGEMENT ===
      // Returns the list of workspaces for the local agency switcher (including tokens ONLY for local single-tenant agency host).
      if (method === 'GET' && urlPath === '/api/workspaces') {
        const clients = db.prepare('SELECT id, name, industry, workspace_token, created_at FROM clients ORDER BY created_at ASC').all();
        return sendJson(res, 200, {
          workspaces: clients.map(c => ({
            id: c.id,
            name: c.name,
            industry: c.industry,
            workspaceToken: c.workspace_token,
            createdAt: c.created_at,
            campaignCount: db.prepare('SELECT COUNT(*) AS n FROM campaigns WHERE client_id = ?').get(c.id).n,
            creatorCount: db.prepare('SELECT COUNT(*) AS n FROM creators WHERE client_id = ?').get(c.id).n,
          })),
          defaultWorkspaceId: defaultClient.id,
        });
      }

      if (method === 'POST' && urlPath === '/api/workspaces') {
        const body = await readJsonBody(req);
        const name = String(body.name || '').trim();
        const industry = String(body.industry || '').trim();
        const seedArchive = body.seedArchive !== false;
        if (!name) return sendJson(res, 400, { error: 'Client name is required.' });
        const exists = db.prepare('SELECT id FROM clients WHERE lower(name) = lower(?)').get(name);
        if (exists) return sendJson(res, 409, { error: `Client workspace "${name}" already exists.` });
        const id = newId('cl');
        const token = newToken();
        const ts = nowIso();
        db.prepare('INSERT INTO clients (id, name, industry, workspace_token, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(id, name, industry, token, ts);
        if (seedArchive) seedCreatorsFromBaseModel(db, id, model);
        return sendJson(res, 201, {
          id, name, industry, workspaceToken: token, createdAt: ts,
          campaignCount: 0,
          creatorCount: db.prepare('SELECT COUNT(*) AS n FROM creators WHERE client_id = ?').get(id).n,
        });
      }

      // === ALL ROUTES BELOW REQUIRE SCOPED WORKSPACE TOKEN ===
      if (urlPath.startsWith('/api/')) {
        const client = requireClient(req, res);
        if (!client) return;

        // Explicit client-ID route check (verifies cross-client isolation if requested)
        const clientCheckMatch = urlPath.match(/^\/api\/clients\/([^/]+)\/campaigns$/);
        if (clientCheckMatch) {
          if (clientCheckMatch[1] !== client.id) {
            return sendJson(res, 403, { error: 'Forbidden: workspace token does not grant access to another client workspace.' });
          }
          const rows = db.prepare('SELECT id, title, current_version_num, approved_version_num, created_at, updated_at FROM campaigns WHERE client_id = ? ORDER BY updated_at DESC').all(client.id);
          return sendJson(res, 200, { campaigns: rows });
        }

        // Creators list (scoped to active client)
        if (method === 'GET' && urlPath === '/api/creators') {
          const creators = listClientCreators(db, client.id);
          const topics = [...new Set(creators.map(c => c.topic))].sort();
          const postsCount = db.prepare('SELECT COUNT(*) AS n FROM creator_posts WHERE client_id = ?').get(client.id).n;
          return sendJson(res, 200, { creators, topics, postsCount });
        }

        // CSV Import Preview (read-only)
        if (method === 'POST' && urlPath === '/api/import/preview') {
          const body = await readJsonBody(req);
          const importType = body.importType === 'posts' ? 'posts' : 'roster';
          const csvText = String(body.csvText || '');
          if (!csvText.trim()) return sendJson(res, 400, { error: 'CSV content is empty.' });
          if (importType === 'roster') {
            const existing = new Set(db.prepare('SELECT creator_id FROM creators WHERE client_id = ?').all(client.id).map(r => r.creator_id));
            return sendJson(res, 200, previewRosterImport(csvText, existing, topicMedians));
          }
          const existingPosts = new Set(db.prepare('SELECT post_id FROM creator_posts WHERE client_id = ?').all(client.id).map(r => r.post_id));
          const knownCreators = new Set(db.prepare('SELECT creator_id FROM creators WHERE client_id = ?').all(client.id).map(r => r.creator_id));
          return sendJson(res, 200, previewPostsImport(csvText, existingPosts, knownCreators));
        }

        // CSV Import Commit (valid rows only, atomic SQLite transaction)
        if (method === 'POST' && urlPath === '/api/import/commit') {
          const body = await readJsonBody(req);
          const importType = body.importType === 'posts' ? 'posts' : 'roster';
          const filename = String(body.filename || `${importType}.csv`).slice(0, 120);
          const csvText = String(body.csvText || '');
          if (!csvText.trim()) return sendJson(res, 400, { error: 'CSV content is empty.' });

          const importId = newId('imp');
          const ts = nowIso();
          let preview;
          if (importType === 'roster') {
            const existing = new Set(db.prepare('SELECT creator_id FROM creators WHERE client_id = ?').all(client.id).map(r => r.creator_id));
            preview = previewRosterImport(csvText, existing, topicMedians);
          } else {
            const existingPosts = new Set(db.prepare('SELECT post_id FROM creator_posts WHERE client_id = ?').all(client.id).map(r => r.post_id));
            const knownCreators = new Set(db.prepare('SELECT creator_id FROM creators WHERE client_id = ?').all(client.id).map(r => r.creator_id));
            preview = previewPostsImport(csvText, existingPosts, knownCreators);
          }
          if (!preview.ok) return sendJson(res, 400, preview);

          const toInsert = preview.rows.filter(r => r.importable);
          db.exec('BEGIN;');
          try {
            if (importType === 'roster') {
              const ins = db.prepare(`
                INSERT INTO creators (
                  client_id, creator_id, creator_name, topic, price, fee_source, fee_date,
                  is_simulated, median, low, high, recent, trend, risk, history_count,
                  topic_count, forecast_basis, audience_demographics, notes, source_import_id, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
              `);
              for (const r of toInsert) {
                const n = r.normalized;
                ins.run(
                  client.id, n.creatorId, n.creatorName, n.topic, n.price, n.feeSource, n.feeDate,
                  n.isSimulated, n.median, n.low, n.high, n.recent, n.trend, n.risk, n.historyCount,
                  n.topicCount, n.forecastBasis, n.notes, importId, ts
                );
              }
            } else {
              const ins = db.prepare(`
                INSERT INTO creator_posts (
                  client_id, post_id, creator_id, published_date, observed_date, topic, views, source_import_id, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
              `);
              for (const r of toInsert) {
                const n = r.normalized;
                ins.run(client.id, n.postId, n.creatorId, n.publishedDate, n.observedDate, n.topic, n.views, importId, ts);
              }
            }
            db.prepare(`
              INSERT INTO imports (id, client_id, import_type, filename, total_rows, imported_rows, duplicate_rows, invalid_rows, warning_rows, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              importId, client.id, importType, filename,
              preview.summary.total, toInsert.length,
              preview.summary.duplicate, preview.summary.invalid, preview.summary.warning, ts
            );
            db.exec('COMMIT;');
          } catch (err) {
            db.exec('ROLLBACK;');
            throw err;
          }

          return sendJson(res, 200, {
            ok: true,
            importId,
            importedCount: toInsert.length,
            summary: preview.summary,
            privacyNotice: preview.privacyNotice || null,
          });
        }

        if (method === 'GET' && urlPath === '/api/imports') {
          const rows = db.prepare('SELECT * FROM imports WHERE client_id = ? ORDER BY created_at DESC LIMIT 30').all(client.id);
          return sendJson(res, 200, { imports: rows });
        }

        // List campaigns for active client ONLY
        if (method === 'GET' && urlPath === '/api/campaigns') {
          const rows = db.prepare('SELECT id, title, current_version_num, approved_version_num, created_at, updated_at FROM campaigns WHERE client_id = ? ORDER BY updated_at DESC').all(client.id);
          const list = rows.map(c => {
            const curV = db.prepare('SELECT budget, topic, status, snapshot_json FROM campaign_versions WHERE campaign_id = ? AND version_num = ?').get(c.id, c.current_version_num);
            const snap = curV ? JSON.parse(curV.snapshot_json) : null;
            return {
              id: c.id,
              title: c.title,
              currentVersionNum: c.current_version_num,
              approvedVersionNum: c.approved_version_num,
              budget: curV?.budget ?? 0,
              topic: curV?.topic ?? null,
              status: curV?.status ?? 'draft',
              spend: snap?.spend ?? 0,
              views: snap?.views ?? 0,
              createdAt: c.created_at,
              updatedAt: c.updated_at,
            };
          });
          return sendJson(res, 200, { campaigns: list });
        }

        // Create new campaign (v1 draft)
        if (method === 'POST' && urlPath === '/api/campaigns') {
          const body = await readJsonBody(req);
          const goal = String(body.goal || '').trim();
          if (!goal) return sendJson(res, 400, { error: 'Campaign brief is required.' });
          const creators = listClientCreators(db, client.id);
          const topics = [...new Set(creators.map(c => c.topic))];
          const creatorIds = creators.map(c => c.id);

          const parsed = BL.localParse(goal, { hasPlan: false, availableTopics: topics, availableCreators: creatorIds });
          if (body.explicitBudget === undefined && parsed.kind === 'clarify') {
            return sendJson(res, 422, { needsClarification: true, clarificationQuestion: parsed.clarificationQuestion, parsed });
          }

          const budgetOp = parsed.operations.find(o => o.type === 'set_budget');
          const budget = Number.isSafeInteger(body.explicitBudget) ? body.explicitBudget : (budgetOp ? budgetOp.amount : 1000000);
          if (!Number.isSafeInteger(budget) || budget < 0) return sendJson(res, 400, { error: 'Budget must be a non-negative integer.' });
          const topic = body.explicitTopic !== undefined ? body.explicitTopic : parsed.topic;
          const audience = String(body.audience || parsed.entities?.ageRange?.raw || '').trim();
          const blocked = Array.isArray(body.blocked) ? body.blocked : parsed.operations.filter(o => o.type === 'exclude_creator').map(o => o.id);
          const pinned = Array.isArray(body.pinned) ? body.pinned : parsed.operations.filter(o => o.type === 'include_creator').map(o => o.id);
          const notices = [];
          if (parsed.entities?.topicInfo?.note) notices.push(parsed.entities.topicInfo.note);
          if (parsed.entities?.audienceNote) notices.push(parsed.entities.audienceNote);
          if (topic === 'Beauty & style' && creators.filter(c => c.topic === 'Beauty & style').length <= 1) {
            notices.push('Only 1 direct Beauty & style creator is active; adjacent How-to and Lifestyle creators are eligible (0.35× fit).');
          }

          const snapshot = computePlanSnapshot(P, creators, budget, topic, blocked, pinned);
          if (!snapshot) return sendJson(res, 422, { error: 'Required creator bookings exceed the requested budget.' });

          const campaignId = newId('cmp');
          const title = String(body.title || goal.slice(0, 58)).trim();
          const ts = nowIso();
          const history = [{ user: goal, title: 'Created draft v1', reply: `${snapshot.picks.length} posts · ₹${snapshot.spend.toLocaleString('en-IN')} allocated · ${snapshot.views.toLocaleString('en-IN')} predicted median views.`, engine: parsed.engine, at: ts }];

          db.exec('BEGIN;');
          try {
            db.prepare('INSERT INTO campaigns (id, client_id, title, current_version_num, approved_version_num, created_at, updated_at) VALUES (?, ?, ?, 1, NULL, ?, ?)')
              .run(campaignId, client.id, title, ts, ts);
            db.prepare(`
              INSERT INTO campaign_versions (campaign_id, client_id, version_num, parent_version_num, goal, audience, topic, budget, blocked_json, pinned_json, notices_json, snapshot_json, status, change_summary, engine, history_json, created_at)
              VALUES (?, ?, 1, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 'Initial draft created', ?, ?, ?)
            `).run(
              campaignId, client.id, goal, audience, topic, budget,
              JSON.stringify(blocked), JSON.stringify(pinned), JSON.stringify(notices),
              JSON.stringify(snapshot), parsed.engine, JSON.stringify(history), ts
            );
            db.exec('COMMIT;');
          } catch (err) {
            db.exec('ROLLBACK;');
            throw err;
          }
          return sendJson(res, 201, getCampaignForClient(db, client.id, campaignId));
        }

        // Single campaign operations (all strictly verified against client.id)
        const campMatch = urlPath.match(/^\/api\/campaigns\/([^/]+)(?:\/([a-z-]+))?$/);
        if (campMatch) {
          const campaignId = campMatch[1];
          const sub = campMatch[2] || '';
          const campaign = getCampaignForClient(db, client.id, campaignId);
          if (!campaign) {
            return sendJson(res, 404, { error: 'Campaign not found in active client workspace.' });
          }

          if (method === 'GET' && !sub) {
            return sendJson(res, 200, campaign);
          }

          // Server-side message interpretation (uses optional third-party AI agent if requested & configured)
          if (method === 'POST' && sub === 'interpret') {
            const body = await readJsonBody(req);
            const message = String(body.message || '').trim();
            if (!message) return sendJson(res, 400, { error: 'Message is required.' });
            const useAi = Boolean(body.useAiAgent);
            const curV = campaign.versions.find(v => v.versionNum === campaign.currentVersionNum);
            const creators = listClientCreators(db, client.id);
            const topics = [...new Set(creators.map(c => c.topic))];
            const creatorIds = creators.map(c => c.id);
            const ctx = {
              hasPlan: true,
              budget: curV.budget,
              topic: curV.topic,
              picks: curV.snapshot.picks.map(p => p.id),
              blocked: curV.blocked,
              pinned: curV.pinned,
              approved: curV.status === 'approved',
              availableTopics: topics,
              availableCreators: creatorIds,
            };

            let parsed = BL.localParse(message, ctx);
            let agentMeta = { used: false, provider: 'local', model: 'offline-parser', latencyMs: 0, estCostUsd: 0, fallbackReason: null };

            if (useAi) {
              const t0 = Date.now();
              const aiRes = await callThirdPartyAgent(message, ctx);
              if (aiRes.ok) {
                const validated = BL.validateLLMResponse(aiRes.proposed, parsed, ctx);
                db.prepare('INSERT INTO ai_audit_log (client_id, provider, model, latency_ms, input_tokens, output_tokens, est_cost_usd, accepted, fallback_reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
                  .run(client.id, aiRes.provider, aiRes.model, aiRes.latencyMs, aiRes.inputTokens, aiRes.outputTokens, aiRes.estCostUsd, validated.ok ? 1 : 0, validated.ok ? null : validated.reason, nowIso());
                if (validated.ok) {
                  parsed = validated.result;
                  agentMeta = { used: true, provider: aiRes.provider, model: aiRes.model, latencyMs: aiRes.latencyMs, estCostUsd: aiRes.estCostUsd, fallbackReason: null };
                } else {
                  agentMeta = { used: false, provider: aiRes.provider, model: aiRes.model, latencyMs: aiRes.latencyMs, estCostUsd: aiRes.estCostUsd, fallbackReason: validated.reason };
                }
              } else {
                db.prepare('INSERT INTO ai_audit_log (client_id, provider, model, latency_ms, input_tokens, output_tokens, est_cost_usd, accepted, fallback_reason, created_at) VALUES (?, ?, ?, ?, 0, 0, 0, 0, ?, ?)')
                  .run(client.id, aiRes.provider, aiRes.model, aiRes.latencyMs || (Date.now() - t0), aiRes.reason, nowIso());
                agentMeta.fallbackReason = aiRes.reason;
              }
            }
            return sendJson(res, 200, { parsed, agentMeta });
          }

          // Read-only preview ("what if") — NEVER modifies saved draft!
          if (method === 'POST' && sub === 'preview') {
            const body = await readJsonBody(req);
            const baseNum = Number(body.baseVersionNum) || campaign.currentVersionNum;
            const baseV = campaign.versions.find(v => v.versionNum === baseNum);
            if (!baseV) return sendJson(res, 404, { error: 'Base version not found.' });
            const creators = listClientCreators(db, client.id);
            const nextBudget = body.budget !== undefined ? Number(body.budget) : baseV.budget;
            const nextTopic = body.topic !== undefined ? body.topic : baseV.topic;
            const nextBlocked = Array.isArray(body.blocked) ? body.blocked : baseV.blocked;
            const nextPinned = Array.isArray(body.pinned) ? body.pinned : baseV.pinned;
            const snap = computePlanSnapshot(P, creators, nextBudget, nextTopic, nextBlocked, nextPinned);
            if (!snap) return sendJson(res, 422, { error: 'Required creator bookings exceed preview budget.' });
            return sendJson(res, 200, {
              preview: {
                baseVersionNum: baseV.versionNum,
                label: body.label || 'Alternative preview',
                budget: nextBudget,
                topic: nextTopic,
                blocked: nextBlocked,
                pinned: nextPinned,
                snapshot: snap,
                diff: P.diff(baseV.snapshot, snap),
              },
            });
          }

          // Create a new draft version (explicit edit OR adopting a preview)
          if (method === 'POST' && sub === 'versions') {
            const body = await readJsonBody(req);
            const curV = campaign.versions.find(v => v.versionNum === campaign.currentVersionNum);
            const creators = listClientCreators(db, client.id);
            const nextBudget = body.budget !== undefined ? Number(body.budget) : curV.budget;
            const nextTopic = body.topic !== undefined ? body.topic : curV.topic;
            const nextAudience = body.audience !== undefined ? String(body.audience) : curV.audience;
            const nextBlocked = Array.isArray(body.blocked) ? [...new Set(body.blocked)] : curV.blocked;
            const nextPinned = Array.isArray(body.pinned) ? [...new Set(body.pinned)] : curV.pinned;
            const nextNotices = Array.isArray(body.notices) ? body.notices : curV.notices;

            if (!Number.isSafeInteger(nextBudget) || nextBudget < 0) return sendJson(res, 400, { error: 'Budget must be a non-negative integer.' });
            const conflict = nextBlocked.filter(id => nextPinned.includes(id));
            if (conflict.length) return sendJson(res, 409, { error: `Conflicting constraint: ${conflict.join(', ')} cannot be both excluded and required.` });

            const snap = computePlanSnapshot(P, creators, nextBudget, nextTopic, nextBlocked, nextPinned);
            if (!snap) return sendJson(res, 422, { error: 'Required creator bookings exceed the requested budget.' });

            const nextNum = campaign.currentVersionNum + 1;
            const ts = nowIso();
            const summary = String(body.changeSummary || `Revised to v${nextNum}`).trim();
            const engine = String(body.engine || 'Offline parser');
            const history = [...curV.history];
            if (body.historyEntry) history.push({ ...body.historyEntry, at: ts });

            db.exec('BEGIN;');
            try {
              db.prepare(`
                INSERT INTO campaign_versions (campaign_id, client_id, version_num, parent_version_num, goal, audience, topic, budget, blocked_json, pinned_json, notices_json, snapshot_json, status, change_summary, engine, history_json, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)
              `).run(
                campaign.id, client.id, nextNum, curV.versionNum, curV.goal, nextAudience, nextTopic, nextBudget,
                JSON.stringify(nextBlocked), JSON.stringify(nextPinned), JSON.stringify(nextNotices),
                JSON.stringify(snap), summary, engine, JSON.stringify(history.slice(-30)), ts
              );
              db.prepare('UPDATE campaigns SET current_version_num = ?, updated_at = ? WHERE id = ? AND client_id = ?')
                .run(nextNum, ts, campaign.id, client.id);
              db.exec('COMMIT;');
            } catch (err) {
              db.exec('ROLLBACK;');
              throw err;
            }
            return sendJson(res, 201, getCampaignForClient(db, client.id, campaign.id));
          }

          // Explicit approval of a specific version
          if (method === 'POST' && sub === 'approve') {
            const body = await readJsonBody(req);
            const targetNum = Number(body.versionNum) || campaign.currentVersionNum;
            const targetV = campaign.versions.find(v => v.versionNum === targetNum);
            if (!targetV) return sendJson(res, 404, { error: 'Version not found.' });
            if (!targetV.snapshot.picks.length) return sendJson(res, 422, { error: 'Cannot approve a plan with 0 creator posts.' });

            const approvalId = newId('apr');
            const ts = nowIso();
            const approvedBy = String(body.approvedBy || 'Campaign Manager').trim();
            const note = String(body.note || '').trim();
            db.exec('BEGIN;');
            try {
              db.prepare('INSERT INTO approvals (id, campaign_id, client_id, version_num, approved_by, note, snapshot_json, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
                .run(approvalId, campaign.id, client.id, targetNum, approvedBy, note, JSON.stringify(targetV.snapshot), ts);
              db.prepare("UPDATE campaign_versions SET status = 'approved' WHERE campaign_id = ? AND version_num = ? AND client_id = ?")
                .run(campaign.id, targetNum, client.id);
              db.prepare('UPDATE campaigns SET approved_version_num = ?, updated_at = ? WHERE id = ? AND client_id = ?')
                .run(targetNum, ts, campaign.id, client.id);
              db.exec('COMMIT;');
            } catch (err) {
              db.exec('ROLLBACK;');
              throw err;
            }
            return sendJson(res, 200, getCampaignForClient(db, client.id, campaign.id));
          }

          // Actual campaign results entry (tied to an approved version)
          if (method === 'POST' && sub === 'results') {
            const body = await readJsonBody(req);
            const versionNum = Number(body.versionNum) || campaign.approvedVersionNum || campaign.currentVersionNum;
            const targetV = campaign.versions.find(v => v.versionNum === versionNum);
            if (!targetV) return sendJson(res, 404, { error: 'Target version not found.' });
            const actualSpend = Number(body.actualSpend);
            const actualViews = Number(body.actualViews);
            const actualPosts = Number(body.actualPosts ?? targetV.snapshot.picks.length);
            const reportedDate = String(body.reportedDate || nowIso().slice(0, 10));
            const notes = String(body.notes || '').trim();
            const breakdown = Array.isArray(body.breakdown) ? body.breakdown : [];
            if (!Number.isFinite(actualSpend) || actualSpend < 0) return sendJson(res, 400, { error: 'actualSpend must be a non-negative number.' });
            if (!Number.isFinite(actualViews) || actualViews < 0) return sendJson(res, 400, { error: 'actualViews must be a non-negative number.' });

            const resId = newId('res');
            const ts = nowIso();
            db.prepare(`
              INSERT INTO campaign_results (id, campaign_id, client_id, version_num, actual_spend, actual_views, actual_posts, reported_date, breakdown_json, notes, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(resId, campaign.id, client.id, versionNum, Math.round(actualSpend), Math.round(actualViews), Math.round(actualPosts), reportedDate, JSON.stringify(breakdown), notes, ts);
            return sendJson(res, 201, getCampaignForClient(db, client.id, campaign.id));
          }
        }

        // AI Audit metrics endpoint
        if (method === 'GET' && urlPath === '/api/ai/stats') {
          const stats = db.prepare(`
            SELECT provider, model, COUNT(*) AS calls, SUM(accepted) AS accepted,
                   ROUND(AVG(latency_ms), 1) AS avg_latency_ms, ROUND(SUM(est_cost_usd), 6) AS total_cost_usd
            FROM ai_audit_log WHERE client_id = ? GROUP BY provider, model
          `).all(client.id);
          return sendJson(res, 200, { configured: getAgentConfig().configured, config: getAgentConfig(), stats });
        }

        return sendJson(res, 404, { error: 'API endpoint not found.' });
      }

      handleStatic(req, res, urlPath);
    } catch (err) {
      console.error('Server error:', err);
      sendJson(res, 500, { error: err?.message || 'Internal server error' });
    }
  });

  server.db = db;
  server.defaultClient = defaultClient;
  return server;
}

// Run standalone when invoked directly: node server.mjs [--port 8080] [--db data/agency.db]
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const portIdx = process.argv.indexOf('--port');
  const dbIdx = process.argv.indexOf('--db');
  const port = portIdx >= 0 ? Number(process.argv[portIdx + 1]) : Number(process.env.PORT || 8080);
  const dbPath = dbIdx >= 0 ? path.resolve(process.argv[dbIdx + 1]) : undefined;
  const server = createAgencyServer({ dbPath });
  server.listen(port, '127.0.0.1', () => {
    const cfg = getAgentConfig();
    console.log(`Spend It Right Agency Server running at http://127.0.0.1:${port}`);
    console.log(`Database initialized. Third-party AI agent: ${cfg.configured ? `${cfg.provider} (${cfg.model})` : 'not configured (offline parser active)'}`);
  });
}
