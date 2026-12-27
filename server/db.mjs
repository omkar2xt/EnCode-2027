/* SQLite database layer with versioned SQL migrations and strict client workspace scoping. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SOURCE_ROOT = path.resolve(__dirname, '..');
const MIGRATIONS_DIR = path.join(SOURCE_ROOT, 'migrations');
const DEFAULT_DB_PATH = path.join(SOURCE_ROOT, 'data', 'agency.db');

export function loadBaseModel() {
  const code = fs.readFileSync(path.join(SOURCE_ROOT, 'dist', 'model.js'), 'utf8');
  const ctx = { window: {} };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return ctx.window.MODEL;
}

export function loadPlanner() {
  const code = fs.readFileSync(path.join(SOURCE_ROOT, 'dist', 'planner.js'), 'utf8');
  const ctx = { globalThis: {} };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return ctx.SpendPlanner;
}

export function nowIso() {
  return new Date().toISOString();
}

export function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function newToken() {
  return crypto.randomBytes(24).toString('hex');
}

export function openDatabase(dbPath = DEFAULT_DB_PATH) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');
  runMigrations(db);
  return db;
}

export function runMigrations(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL);`);
  const applied = new Set(db.prepare('SELECT version FROM schema_migrations').all().map(r => r.version));
  const files = fs.readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql')).sort();
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    db.exec('BEGIN;');
    try {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(file, nowIso());
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }
  }
}

export function seedCreatorsFromBaseModel(db, clientId, baseModel) {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO creators (
      client_id, creator_id, creator_name, topic, price, fee_source, fee_date,
      is_simulated, median, low, high, recent, trend, risk, history_count,
      topic_count, forecast_basis, audience_demographics, notes, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
  `);
  const ts = nowIso();
  for (const c of baseModel.creators) {
    stmt.run(
      clientId,
      c.id,
      c.id, // anonymized ID only; no inferred demographics
      c.topic,
      c.price,
      'Simulated archive formula',
      baseModel.asOf,
      1,
      c.median,
      c.low,
      c.high,
      c.recent,
      c.trend,
      c.risk,
      c.historyCount,
      c.topicCount,
      'Trained model snapshot (2018-06-15)',
      'Anonymized YouTube trending creator; no audience demographics available.',
      ts
    );
  }
}

export function ensureDefaultWorkspace(db, baseModel) {
  const existing = db.prepare('SELECT id, name, industry, workspace_token, created_at FROM clients ORDER BY created_at ASC LIMIT 1').get();
  if (existing) return existing;
  const id = newId('cl');
  const token = newToken();
  const ts = nowIso();
  db.prepare('INSERT INTO clients (id, name, industry, workspace_token, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, 'Default Agency Demo', 'Consumer Skincare', token, ts);
  seedCreatorsFromBaseModel(db, id, baseModel);
  return { id, name: 'Default Agency Demo', industry: 'Consumer Skincare', workspace_token: token, created_at: ts };
}

export function getClientByToken(db, token) {
  if (!token || typeof token !== 'string') return null;
  return db.prepare('SELECT id, name, industry, workspace_token, created_at FROM clients WHERE workspace_token = ?').get(token) || null;
}

export function formatCreatorRow(r) {
  return {
    id: r.creator_id,
    name: r.creator_name,
    topic: r.topic,
    price: r.price,
    feeSource: r.fee_source,
    feeDate: r.fee_date,
    isSimulated: Boolean(r.is_simulated),
    median: r.median,
    low: r.low,
    high: r.high,
    recent: r.recent,
    trend: r.trend,
    risk: r.risk,
    historyCount: r.history_count,
    topicCount: r.topic_count,
    forecastBasis: r.forecast_basis,
    audienceDemographics: null, // Explicitly never inferred from creator names
    notes: r.notes || '',
  };
}

export function listClientCreators(db, clientId) {
  return db.prepare('SELECT * FROM creators WHERE client_id = ? ORDER BY topic ASC, creator_id ASC')
    .all(clientId)
    .map(formatCreatorRow);
}

export function computePlanSnapshot(planner, creators, budget, topic, blocked = [], pinned = []) {
  const solved = planner.solve(creators, budget, topic, blocked, pinned);
  if (!solved) return null;
  return {
    picks: solved.picks.map(c => ({
      id: c.id,
      name: c.name || c.id,
      topic: c.topic,
      price: c.price,
      feeSource: c.feeSource || 'Simulated archive formula',
      feeDate: c.feeDate || '2018-06-15',
      isSimulated: c.isSimulated !== false,
      median: c.median,
      low: c.low,
      high: c.high,
      recent: c.recent,
      trend: c.trend,
      risk: c.risk,
      historyCount: c.historyCount,
      forecastBasis: c.forecastBasis || 'Trained model snapshot',
    })),
    spend: solved.spend,
    remaining: budget - solved.spend,
    views: solved.views,
    lowSum: solved.lowSum,
    highSum: solved.highSum,
    utility: Math.round(solved.utility),
    eligibleCount: solved.eligibleCount,
  };
}

export function getCampaignForClient(db, clientId, campaignId) {
  const camp = db.prepare('SELECT * FROM campaigns WHERE id = ? AND client_id = ?').get(campaignId, clientId);
  if (!camp) return null;
  const versions = db.prepare('SELECT * FROM campaign_versions WHERE campaign_id = ? AND client_id = ? ORDER BY version_num ASC')
    .all(campaignId, clientId)
    .map(v => ({
      versionNum: v.version_num,
      parentVersionNum: v.parent_version_num,
      goal: v.goal,
      audience: v.audience,
      topic: v.topic,
      budget: v.budget,
      blocked: JSON.parse(v.blocked_json),
      pinned: JSON.parse(v.pinned_json),
      notices: JSON.parse(v.notices_json),
      snapshot: JSON.parse(v.snapshot_json),
      status: v.status,
      changeSummary: v.change_summary,
      engine: v.engine,
      history: JSON.parse(v.history_json),
      createdAt: v.created_at,
    }));
  const approvals = db.prepare('SELECT * FROM approvals WHERE campaign_id = ? AND client_id = ? ORDER BY approved_at DESC')
    .all(campaignId, clientId)
    .map(a => ({
      id: a.id,
      versionNum: a.version_num,
      approvedBy: a.approved_by,
      note: a.note,
      snapshot: JSON.parse(a.snapshot_json),
      approvedAt: a.approved_at,
    }));
  const results = db.prepare('SELECT * FROM campaign_results WHERE campaign_id = ? AND client_id = ? ORDER BY created_at DESC')
    .all(campaignId, clientId)
    .map(r => ({
      id: r.id,
      versionNum: r.version_num,
      actualSpend: r.actual_spend,
      actualViews: r.actual_views,
      actualPosts: r.actual_posts,
      reportedDate: r.reported_date,
      breakdown: JSON.parse(r.breakdown_json),
      notes: r.notes,
      createdAt: r.created_at,
    }));
  return {
    id: camp.id,
    clientId: camp.client_id,
    title: camp.title,
    currentVersionNum: camp.current_version_num,
    approvedVersionNum: camp.approved_version_num,
    createdAt: camp.created_at,
    updatedAt: camp.updated_at,
    versions,
    approvals,
    results,
  };
}
