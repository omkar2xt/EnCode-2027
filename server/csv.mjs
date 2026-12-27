/* RFC-4180 style CSV parser and strict validator for agency rosters, fee quotes, and historical posts.
 * Privacy rule: NEVER infer audience language, location, or demographics from a creator's name.
 */

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NAME_DEMOGRAPHIC_HINT_RE = /(delhi|mumbai|bangalore|bengaluru|chennai|kolkata|pune|hyderabad|jaipur|hindi|tamil|telugu|marathi|bengali|kannada|punjabi|malayalam|gujarati|priya|rahul|amit|neha|pooja|ananya|rohit|arjun|\b(india|english|mom|dad|mother|father|girl|boy|women|woman|men|man|lady|bhai|didi|aunty|uncle|student|teen|senior)\b)/i;

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const src = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(field.trim());
      if (row.some(c => c !== '')) rows.push(row);
      row = [];
      field = '';
      i++;
    } else if (ch === '\n' || ch === '\r') {
      row.push(field.trim());
      if (row.some(c => c !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some(c => c !== '')) rows.push(row);
  if (!rows.length) return { headers: [], records: [] };
  const headers = rows[0].map(h => h.toLowerCase().trim().replace(/\s+/g, '_'));
  const records = rows.slice(1).map((vals, idx) => {
    const obj = { __line: idx + 2 };
    headers.forEach((h, col) => { obj[h] = vals[col] ?? ''; });
    return obj;
  });
  return { headers, records };
}

function isValidIsoDate(s) {
  if (!ISO_DATE_RE.test(String(s || ''))) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function parseIntStrict(raw) {
  const cleaned = String(raw ?? '').replace(/,/g, '').replace(/^₹\s*/i, '').trim();
  if (cleaned === '') return null;
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return NaN;
  return Math.round(Number(cleaned));
}

export function previewRosterImport(csvText, existingCreatorIds = new Set(), topicMedians = {}) {
  const { headers, records } = parseCsv(csvText);
  const required = ['creator_id', 'creator_name', 'topic', 'fee_inr', 'fee_source', 'fee_date'];
  const missingHeaders = required.filter(h => !headers.includes(h));
  if (missingHeaders.length) {
    return {
      importType: 'roster',
      ok: false,
      error: `Missing required CSV column(s): ${missingHeaders.join(', ')}`,
      requiredColumns: required,
      summary: { total: 0, valid: 0, warning: 0, duplicate: 0, invalid: 0 },
      privacyNotice: 'Audience language, location, and demographics are never inferred from creator names.',
      rows: [],
    };
  }

  const seenInFile = new Set();
  const rows = [];
  let valid = 0, warning = 0, duplicate = 0, invalid = 0;

  for (const rec of records) {
    const issues = [];
    const warnings = [];
    let status = 'valid';

    const creatorId = String(rec.creator_id || '').trim().toUpperCase();
    const creatorName = String(rec.creator_name || '').trim();
    const topic = String(rec.topic || '').trim();
    const feeInr = parseIntStrict(rec.fee_inr);
    const feeSource = String(rec.fee_source || '').trim();
    const feeDate = String(rec.fee_date || '').trim();

    if (!creatorId) issues.push('Missing creator_id');
    else if (!/^[A-Z][A-Z0-9_-]{1,20}$/.test(creatorId)) issues.push(`Invalid creator_id format "${creatorId}"`);
    if (!creatorName) issues.push('Missing creator_name');
    if (!topic) issues.push('Missing topic');
    if (feeInr === null) issues.push('Missing fee_inr');
    else if (!Number.isFinite(feeInr) || feeInr < 0) issues.push(`Invalid fee_inr "${rec.fee_inr}" (must be non-negative integer)`);
    if (!feeSource) issues.push('Missing fee_source');
    if (!feeDate) issues.push('Missing fee_date');
    else if (!isValidIsoDate(feeDate)) issues.push(`Invalid fee_date "${feeDate}" (use YYYY-MM-DD)`);

    // Duplicates check
    if (creatorId && seenInFile.has(creatorId)) {
      status = 'duplicate';
      issues.push(`Duplicate creator_id "${creatorId}" in CSV file`);
    } else if (creatorId && existingCreatorIds.has(creatorId)) {
      status = 'duplicate';
      issues.push(`Creator "${creatorId}" already exists in this client workspace`);
    }
    if (creatorId) seenInFile.add(creatorId);

    // Optional forecast / history columns
    const recentRaw = parseIntStrict(rec.recent_avg_views);
    const medianRaw = parseIntStrict(rec.median_forecast_views);
    const histRaw = parseIntStrict(rec.history_count);
    if (recentRaw !== null && (!Number.isFinite(recentRaw) || recentRaw < 0)) issues.push(`Invalid recent_avg_views "${rec.recent_avg_views}"`);
    if (medianRaw !== null && (!Number.isFinite(medianRaw) || medianRaw < 0)) issues.push(`Invalid median_forecast_views "${rec.median_forecast_views}"`);
    if (histRaw !== null && (!Number.isFinite(histRaw) || histRaw < 0)) issues.push(`Invalid history_count "${rec.history_count}"`);

    const topicFallback = topicMedians[topic] || 300000;
    const median = Number.isFinite(medianRaw) && medianRaw >= 0 ? medianRaw : (Number.isFinite(recentRaw) && recentRaw >= 0 ? recentRaw : topicFallback);
    const recent = Number.isFinite(recentRaw) && recentRaw >= 0 ? recentRaw : median;
    const historyCount = Number.isFinite(histRaw) && histRaw >= 0 ? histRaw : 0;
    const forecastBasis = Number.isFinite(medianRaw) && medianRaw >= 0
      ? 'Imported forecast override'
      : Number.isFinite(recentRaw) && recentRaw >= 0
        ? 'Client recent-average estimate'
        : 'Topic median fallback (no history)';

    if (!Number.isFinite(medianRaw) && !Number.isFinite(recentRaw)) {
      warnings.push('No view history provided; using topic median fallback.');
    }

    // Strict privacy check: flag names that look like demographic hints so users confirm NO inference occurred!
    if (creatorName && NAME_DEMOGRAPHIC_HINT_RE.test(creatorName)) {
      warnings.push('Name suggests possible location/language/gender — NOT inferred; demographics stay blank.');
    }

    const riskRaw = String(rec.risk || '').toLowerCase().trim();
    const risk = ['steady', 'volatile', 'thin'].includes(riskRaw)
      ? riskRaw
      : (historyCount < 6 ? 'thin' : 'steady');

    if (status === 'duplicate') {
      duplicate++;
    } else if (issues.length > 0) {
      status = 'invalid';
      invalid++;
    } else if (warnings.length > 0) {
      status = 'warning';
      warning++;
      valid++; // importable with warnings!
    } else {
      valid++;
    }

    // Conformal-like fallback interval when not supplied (±0.935 log radius matching model calibration)
    const low = Math.max(0, Math.round(Math.expm1(Math.max(0, Math.log1p(median) - 0.93526))));
    const high = Math.round(Math.expm1(Math.log1p(median) + 0.93526));

    rows.push({
      line: rec.__line,
      status,
      importable: status === 'valid' || status === 'warning',
      issues,
      warnings,
      normalized: {
        creatorId,
        creatorName,
        topic,
        price: Number.isFinite(feeInr) ? feeInr : 0,
        feeSource,
        feeDate,
        isSimulated: /simulat/i.test(feeSource) ? 1 : 0,
        median,
        low,
        high,
        recent,
        trend: Number.isFinite(Number(rec.trend)) && String(rec.trend).trim() !== '' ? Number(rec.trend) : 0,
        risk,
        historyCount,
        topicCount: historyCount,
        forecastBasis,
        audienceDemographics: null, // ALWAYS null — never inferred from creator_name!
        notes: String(rec.notes || '').trim(),
      },
    });
  }

  return {
    importType: 'roster',
    ok: true,
    requiredColumns: required,
    summary: { total: records.length, valid, warning, duplicate, invalid },
    privacyNotice: 'Strict rule enforced: audience language, location, and demographics are NEVER inferred from creator names.',
    rows,
  };
}

export function previewPostsImport(csvText, existingPostIds = new Set(), knownCreatorIds = new Set()) {
  const { headers, records } = parseCsv(csvText);
  const required = ['post_id', 'creator_id', 'published_date', 'observed_date', 'topic', 'views'];
  const missingHeaders = required.filter(h => !headers.includes(h));
  if (missingHeaders.length) {
    return {
      importType: 'posts',
      ok: false,
      error: `Missing required CSV column(s): ${missingHeaders.join(', ')}`,
      requiredColumns: required,
      summary: { total: 0, valid: 0, warning: 0, duplicate: 0, invalid: 0 },
      rows: [],
    };
  }

  const seenInFile = new Set();
  const rows = [];
  let valid = 0, warning = 0, duplicate = 0, invalid = 0;

  for (const rec of records) {
    const issues = [];
    const warnings = [];
    let status = 'valid';

    const postId = String(rec.post_id || '').trim();
    const creatorId = String(rec.creator_id || '').trim().toUpperCase();
    const pubDate = String(rec.published_date || '').trim();
    const obsDate = String(rec.observed_date || '').trim();
    const topic = String(rec.topic || '').trim();
    const views = parseIntStrict(rec.views);

    if (!postId) issues.push('Missing post_id');
    if (!creatorId) issues.push('Missing creator_id');
    if (!pubDate) issues.push('Missing published_date');
    else if (!isValidIsoDate(pubDate)) issues.push(`Invalid published_date "${pubDate}" (use YYYY-MM-DD)`);
    if (!obsDate) issues.push('Missing observed_date');
    else if (!isValidIsoDate(obsDate)) issues.push(`Invalid observed_date "${obsDate}" (use YYYY-MM-DD)`);
    if (isValidIsoDate(pubDate) && isValidIsoDate(obsDate) && obsDate < pubDate) {
      issues.push('observed_date cannot be before published_date');
    }
    if (!topic) issues.push('Missing topic');
    if (views === null) issues.push('Missing views');
    else if (!Number.isFinite(views) || views < 0) issues.push(`Invalid views "${rec.views}"`);

    if (postId && seenInFile.has(postId)) {
      status = 'duplicate';
      issues.push(`Duplicate post_id "${postId}" in CSV file`);
    } else if (postId && existingPostIds.has(postId)) {
      status = 'duplicate';
      issues.push(`Post "${postId}" already exists in this client workspace`);
    }
    if (postId) seenInFile.add(postId);

    if (creatorId && !knownCreatorIds.has(creatorId)) {
      warnings.push(`Creator "${creatorId}" is not in the current client roster yet.`);
    }

    if (status === 'duplicate') {
      duplicate++;
    } else if (issues.length > 0) {
      status = 'invalid';
      invalid++;
    } else if (warnings.length > 0) {
      status = 'warning';
      warning++;
      valid++;
    } else {
      valid++;
    }

    rows.push({
      line: rec.__line,
      status,
      importable: status === 'valid' || status === 'warning',
      issues,
      warnings,
      normalized: { postId, creatorId, publishedDate: pubDate, observedDate: obsDate, topic, views: Number.isFinite(views) ? views : 0 },
    });
  }

  return {
    importType: 'posts',
    ok: true,
    requiredColumns: required,
    summary: { total: records.length, valid, warning, duplicate, invalid },
    rows,
  };
}
