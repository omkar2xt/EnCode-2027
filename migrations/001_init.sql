-- Migration 001: Multi-client agency schema for Spend It Right
-- Enforces strict client workspace scoping, immutable version history,
-- auditable fee provenance, approval snapshots, and actual results tracking.

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  industry TEXT DEFAULT '',
  workspace_token TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS creators (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id TEXT NOT NULL,
  creator_id TEXT NOT NULL,
  creator_name TEXT NOT NULL DEFAULT '',
  topic TEXT NOT NULL,
  price INTEGER NOT NULL CHECK (price >= 0),
  fee_source TEXT NOT NULL,
  fee_date TEXT NOT NULL,
  is_simulated INTEGER NOT NULL DEFAULT 0,
  median INTEGER NOT NULL CHECK (median >= 0),
  low INTEGER NOT NULL CHECK (low >= 0),
  high INTEGER NOT NULL CHECK (high >= 0),
  recent INTEGER NOT NULL CHECK (recent >= 0),
  trend REAL NOT NULL DEFAULT 0,
  risk TEXT NOT NULL CHECK (risk IN ('steady', 'volatile', 'thin')),
  history_count INTEGER NOT NULL DEFAULT 0,
  topic_count INTEGER NOT NULL DEFAULT 0,
  forecast_basis TEXT NOT NULL DEFAULT 'Trained model snapshot',
  -- Privacy invariant: audience language/location/demographics are NEVER inferred from names
  audience_demographics TEXT DEFAULT NULL,
  notes TEXT DEFAULT '',
  source_import_id TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(client_id, creator_id),
  FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS creator_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  creator_id TEXT NOT NULL,
  published_date TEXT NOT NULL,
  observed_date TEXT NOT NULL,
  topic TEXT NOT NULL,
  views INTEGER NOT NULL CHECK (views >= 0),
  source_import_id TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(client_id, post_id),
  FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS imports (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  import_type TEXT NOT NULL CHECK (import_type IN ('roster', 'posts')),
  filename TEXT NOT NULL,
  total_rows INTEGER NOT NULL,
  imported_rows INTEGER NOT NULL,
  duplicate_rows INTEGER NOT NULL,
  invalid_rows INTEGER NOT NULL,
  warning_rows INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS campaigns (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  title TEXT NOT NULL,
  current_version_num INTEGER NOT NULL DEFAULT 0,
  approved_version_num INTEGER DEFAULT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS campaign_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  version_num INTEGER NOT NULL,
  parent_version_num INTEGER DEFAULT NULL,
  goal TEXT NOT NULL,
  audience TEXT DEFAULT '',
  topic TEXT DEFAULT NULL,
  budget INTEGER NOT NULL CHECK (budget >= 0),
  blocked_json TEXT NOT NULL DEFAULT '[]',
  pinned_json TEXT NOT NULL DEFAULT '[]',
  notices_json TEXT NOT NULL DEFAULT '[]',
  snapshot_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'approved')) DEFAULT 'draft',
  change_summary TEXT NOT NULL DEFAULT '',
  engine TEXT NOT NULL DEFAULT 'Offline parser',
  history_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  UNIQUE(campaign_id, version_num),
  FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE,
  FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  version_num INTEGER NOT NULL,
  approved_by TEXT NOT NULL DEFAULT 'Campaign Manager',
  note TEXT DEFAULT '',
  snapshot_json TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE,
  FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS campaign_results (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  version_num INTEGER NOT NULL,
  actual_spend INTEGER NOT NULL CHECK (actual_spend >= 0),
  actual_views INTEGER NOT NULL CHECK (actual_views >= 0),
  actual_posts INTEGER NOT NULL DEFAULT 0,
  reported_date TEXT NOT NULL,
  breakdown_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT DEFAULT '',
  created_at TEXT NOT NULL,
  FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE,
  FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ai_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id TEXT,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  latency_ms INTEGER NOT NULL,
  input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  est_cost_usd REAL DEFAULT 0,
  accepted INTEGER NOT NULL DEFAULT 0,
  fallback_reason TEXT DEFAULT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_creators_client ON creators(client_id);
CREATE INDEX IF NOT EXISTS idx_campaigns_client ON campaigns(client_id);
CREATE INDEX IF NOT EXISTS idx_versions_campaign ON campaign_versions(campaign_id, version_num);
CREATE INDEX IF NOT EXISTS idx_results_campaign ON campaign_results(campaign_id);
