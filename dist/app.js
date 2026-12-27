(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const baseModel = window.MODEL;
  const P = SpendPlanner;
  const BL = BriefLanguage;

  const inr = n => '₹' + Math.round(n).toLocaleString('en-IN');
  const signedInr = n => (n >= 0 ? '+' : '−') + inr(Math.abs(n));
  const num = n => Math.round(n).toLocaleString('en-IN');
  const signedNum = n => (n >= 0 ? '+' : '−') + num(Math.abs(n));
  const short = n => (Math.abs(n) >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : Math.abs(n) >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : num(n));
  const escape = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const example = 'We are launching a sunscreen for college students and have ₹10 lakh. Which creators should we back?';
  const storageKey = 'spend-it-right-state-v2';
  const legacyStorageKey = 'spend-it-right-approved-v1';
  const wsStorageKey = 'spend-it-right-ws-token';
  const campStorageKey = 'spend-it-right-active-camp';

  // Active runtime state
  let serverOnline = false;
  let aiConfigured = false;
  let aiProviderLabel = 'AI Agent';
  let workspaces = [];
  let activeWorkspace = null; // { id, name, workspaceToken }
  let campaigns = [];
  let activeCampaign = null; // full server campaign record with versions[], approvals[], results[]
  let viewingVersionNum = null; // allows reopening exact approved version read-only or inspecting history
  let pool = [...baseModel.creators];
  let topicList = [...new Set(pool.map(c => c.topic))];
  let creatorIds = pool.map(c => c.id);
  let state = null; // local UI draft view
  let current = null; // solved snapshot for active state
  let alt = null; // suggested creator comparison
  let pendingAlternative = null; // { title, description, nextState, plan }
  let lastImportPreview = null;
  let evaluationData = null;

  const byId = id => pool.find(c => c.id === id);

  function setPool(creators) {
    pool = creators.map(c => ({
      ...c,
      feeSource: c.feeSource || 'Simulated archive formula',
      feeDate: c.feeDate || baseModel.asOf,
      isSimulated: c.isSimulated !== false,
      forecastBasis: c.forecastBasis || 'Trained model snapshot',
    }));
    topicList = [...new Set(pool.map(c => c.topic))].sort();
    creatorIds = pool.map(c => c.id);
  }

  async function api(url, opts = {}) {
    const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    if (activeWorkspace?.workspaceToken) headers['X-Workspace-Token'] = activeWorkspace.workspaceToken;
    const res = await fetch(url, { ...opts, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function evaluate(s) {
    return P.solve(pool, s.budget, s.topic, s.blocked, s.pinned);
  }

  function persistLocal() {
    if (serverOnline) return;
    try {
      if (state) localStorage.setItem(storageKey, JSON.stringify(state));
      else localStorage.removeItem(storageKey);
      if (state?.approved) localStorage.setItem(legacyStorageKey, JSON.stringify(state));
      else localStorage.removeItem(legacyStorageKey);
    } catch {}
  }

  function clearLocal() {
    try {
      localStorage.removeItem(storageKey);
      localStorage.removeItem(legacyStorageKey);
    } catch {}
  }

  function message(title, body, tone = 'info', meta = '', targetId = 'feedback') {
    const el = $(targetId);
    if (!el) return;
    const cls = tone === 'warn' ? 'feedback warn' : tone === 'error' ? 'feedback error' : tone === 'ok' ? 'feedback ok' : 'feedback';
    el.className = cls;
    el.innerHTML = '<strong>' + escape(title) + '</strong><p>' + escape(body) + '</p>' + (meta ? '<small>' + escape(meta) + '</small>' : '');
    el.hidden = false;
  }

  function switchTab(tabName) {
    document.querySelectorAll('.tab').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    for (const t of ['plan', 'compare', 'import', 'results']) {
      $('view-' + t).hidden = t !== tabName;
    }
    if (tabName === 'compare') renderCompareView();
    if (tabName === 'import') renderRosterSummary();
    if (tabName === 'results') renderResultsView();
  }

  function logTurn(userText, replyTitle, replyBody, engine) {
    if (!state) return;
    if (!Array.isArray(state.history)) state.history = [];
    state.history.push({ user: userText, title: replyTitle, reply: replyBody, engine: engine || state.engine });
    if (state.history.length > 25) state.history = state.history.slice(-25);
  }

  function legend() {
    const sample = ['C1259', 'C1025', 'C0799'].map(byId).filter(Boolean);
    const use = sample.length ? sample : pool.slice(0, 3);
    const scale = Math.max(...use.flatMap(x => [x.median, x.recent]), 1);
    $('chart').innerHTML = use.map(c =>
      '<div class="barrow"><span>' + escape(c.id) + '</span>' +
      '<div class="bartrack"><i style="width:' + Math.max(1, 100 * c.median / scale) + '%"></i>' +
      '<i style="width:' + Math.max(1, 100 * c.recent / scale) + '%"></i></div>' +
      '<strong>' + short(c.median) + '</strong></div>'
    ).join('');
  }

  function reasonCell(c) {
    const isPinned = state.pinned.includes(c.id);
    const info = P.explainCreator(c, state.topic, isPinned);
    const riskCls = c.risk === 'steady' ? '' : 'warn';
    const trendCls = info.trendPct > 0 ? 'up' : info.trendPct < 0 ? 'down' : '';
    const chips = [
      isPinned ? '<span class="chip pin">Required override</span>' : '',
      '<span class="chip ' + riskCls + '">' + escape(info.riskLabel) + '</span>',
      '<span class="chip ' + trendCls + '">' + escape(info.trendLabel) + '</span>',
    ].filter(Boolean).join('');
    return '<div class="chips">' + chips + '</div>' +
      '<small>' + escape(info.fitLabel) + ' · ' + c.historyCount + ' prior posts · Score ' + short(info.score) + ' (' + short(info.roiPerLakh) + '/L)</small>';
  }

  function summaryBox(tag, v, sub = '') {
    return '<dl><dt>' + escape(tag) + '</dt><dd>' + escape(v) + '</dd>' + (sub ? '<small>' + escape(sub) + '</small>' : '') + '</dl>';
  }

  function syncStateFromCampaign(camp, versionNum = null) {
    activeCampaign = camp;
    if (!camp) {
      state = null;
      current = null;
      viewingVersionNum = null;
      return;
    }
    const targetNum = versionNum || camp.currentVersionNum;
    const v = camp.versions.find(x => x.versionNum === targetNum) || camp.versions[camp.versions.length - 1];
    viewingVersionNum = v.versionNum;
    state = {
      goal: v.goal,
      audience: v.audience || '',
      budget: v.budget,
      topic: v.topic,
      blocked: [...v.blocked],
      pinned: [...v.pinned],
      approved: v.status === 'approved',
      engine: v.engine,
      notices: [...v.notices],
      history: [...v.history],
      versionNum: v.versionNum,
      snapshotOverride: v.snapshot, // Exact frozen snapshot for reopened versions!
    };
    current = v.snapshot;
    try { localStorage.setItem(campStorageKey, camp.id); } catch {}
  }

  function renderWorkspaceBar() {
    $('workspaceControls').hidden = !serverOnline;
    $('agencyNav').hidden = false;
    $('serverBadge').textContent = serverOnline ? 'SQLite saved' : 'Offline mode';
    $('serverBadge').className = serverOnline ? 'badge-mode live' : 'badge-mode';
    $('aiToggleWrap').hidden = !serverOnline;
    $('aiToggleLabel').textContent = aiConfigured ? `AI Agent (${aiProviderLabel})` : 'AI Agent (no key)';
    $('useAiToggle').disabled = !aiConfigured;
    if (serverOnline) {
      $('workspaceSelect').innerHTML = workspaces.map(w =>
        `<option value="${escape(w.id)}" ${activeWorkspace?.id === w.id ? 'selected' : ''}>${escape(w.name)} (${w.creatorCount} creators)</option>`
      ).join('');
      const opts = ['<option value="">+ New campaign…</option>'].concat(campaigns.map(c =>
        `<option value="${escape(c.id)}" ${activeCampaign?.id === c.id ? 'selected' : ''}>${escape(c.title)} · v${c.currentVersionNum} (${c.approvedVersionNum ? 'Approved v' + c.approvedVersionNum : 'Draft'})</option>`
      ));
      $('campaignSelect').innerHTML = opts.join('');
    } else {
      $('campaignSelect').innerHTML = '<option value="">Offline local draft</option>';
    }
  }

  function renderAlternative() {
    if (!pendingAlternative || !state || !current) {
      $('alternative').hidden = true;
      return;
    }
    const pa = pendingAlternative;
    const altPlan = pa.plan;
    const diff = P.diff(current, altPlan);
    $('altTitle').textContent = pa.title;
    $('altSummary').textContent = pa.description;
    const spendDelta = altPlan.spend - current.spend;
    const viewsDelta = altPlan.views - current.views;
    $('altMetrics').innerHTML =
      '<dl class="altStat"><dt>Budget</dt><dd>' + inr(pa.nextState.budget) + '</dd><small>vs ' + inr(state.budget) + '</small></dl>' +
      '<dl class="altStat"><dt>Allocated fees</dt><dd>' + inr(altPlan.spend) + '</dd><small>' + signedInr(spendDelta) + ' · ' + inr(pa.nextState.budget - altPlan.spend) + ' left</small></dl>' +
      '<dl class="altStat"><dt>Predicted views</dt><dd>' + short(altPlan.views) + '</dd><small>' + signedNum(viewsDelta) + ' vs current</small></dl>' +
      '<dl class="altStat"><dt>Creator count</dt><dd>' + altPlan.picks.length + '</dd><small>' + escape(altPlan.picks.map(c => c.id).join(', ') || 'None') + '</small></dl>';
    const parts = [];
    if (diff.added.length) parts.push('Adds: ' + diff.added.map(c => `${c.id} (${c.topic}, ${inr(c.price)}, ${c.risk})`).join(', '));
    if (diff.removed.length) parts.push('Removes: ' + diff.removed.map(c => `${c.id} (${c.topic}, ${inr(c.price)}, ${c.risk})`).join(', '));
    if (!diff.added.length && !diff.removed.length) parts.push('Same creator picks as the current plan (only reserve budget changes).');
    $('altDiff').textContent = parts.join(' · ') + ' — Current draft stays unchanged until you adopt.';
    $('alternative').hidden = false;
    try { $('alternative').scrollIntoView({ block: 'nearest' }); } catch {}
  }

  function renderVersionsList() {
    if (!serverOnline || !activeCampaign) {
      $('versionsBox').hidden = true;
      return;
    }
    const vs = activeCampaign.versions || [];
    $('versionsBox').hidden = vs.length === 0;
    $('versionCount').textContent = String(vs.length);
    $('versionsList').innerHTML = vs.slice().reverse().map(v => {
      const isApr = v.status === 'approved';
      const isCur = v.versionNum === viewingVersionNum;
      return `<div class="verRow ${isApr ? 'approved' : ''}">` +
        `<div><strong>v${v.versionNum}${isCur ? ' (viewing)' : ''} · ${isApr ? 'Approved' : 'Draft'}</strong> — ${escape(v.changeSummary)}<br>` +
        `<small>Budget ${inr(v.budget)} · Allocated ${inr(v.snapshot.spend)} · Views ${short(v.snapshot.views)} · ${escape(v.snapshot.picks.map(p => p.id).join(', ') || 'none')}</small></div>` +
        `<div class="inlineGroup">` +
        `<button class="ghost sm" type="button" data-open-ver="${v.versionNum}">Open v${v.versionNum}</button>` +
        `<button class="ghost sm" type="button" data-cmp-ver="${v.versionNum}">Compare</button>` +
        `</div></div>`;
    }).join('');
  }

  function render() {
    renderWorkspaceBar();
    if (!state) {
      $('planHead').hidden = true;
      $('commands').hidden = true;
      $('decision').hidden = true;
      $('new').hidden = true;
      $('alternative').hidden = true;
      $('intro').hidden = false;
      $('briefLabel').textContent = 'What’s the campaign?';
      $('formHint').textContent = 'Brief + budget';
      $('send').textContent = 'Build spending plan';
      $('brief').value = example;
      legend();
      return;
    }

    const s = state;
    current = s.snapshotOverride || evaluate(s) || { picks: [], spend: 0, remaining: s.budget, views: 0, lowSum: 0, highSum: 0, utility: 0, eligibleCount: 0 };
    for (const id of ['planHead', 'commands', 'decision', 'new']) $(id).hidden = false;
    $('intro').hidden = true;
    $('goal').textContent = s.goal;
    $('audienceLine').hidden = !s.audience;
    $('audienceLine').textContent = s.audience ? `Target audience noted: ${s.audience} (unverified in 2018 trending archive)` : '';
    $('state').className = s.approved ? 'state done' : 'state';
    $('state').textContent = s.approved ? 'Approved' : 'Draft for review';

    if (serverOnline && activeCampaign) {
      $('versionBadge').hidden = false;
      $('versionBadge').textContent = `v${viewingVersionNum}`;
      const aprNum = activeCampaign.approvedVersionNum;
      $('reopenApprovedBtn').hidden = !aprNum || aprNum === viewingVersionNum;
      if (aprNum) $('reopenApprovedBtn').textContent = `Reopen approved (v${aprNum})`;
    } else {
      $('versionBadge').hidden = true;
      $('reopenApprovedBtn').hidden = true;
    }

    const notices = Array.isArray(s.notices) ? s.notices.filter(Boolean) : [];
    $('notices').hidden = notices.length === 0;
    $('notices').innerHTML = notices.map(n => '<div class="notice">' + escape(n) + '</div>').join('');

    const pills = [];
    for (const id of s.blocked) {
      pills.push('<span class="pill blocked">Excluded: ' + escape(id) + ' <button type="button" data-action="unblock" data-id="' + escape(id) + '" aria-label="Remove exclusion for ' + escape(id) + '">×</button></span>');
    }
    for (const id of s.pinned) {
      pills.push('<span class="pill pinned">Required: ' + escape(id) + ' <button type="button" data-action="unpin" data-id="' + escape(id) + '" aria-label="Unpin ' + escape(id) + '">×</button></span>');
    }
    $('constraints').hidden = pills.length === 0;
    $('constraints').innerHTML = pills.join('');

    const feeSum = current.picks.reduce((acc, c) => acc + c.price, 0);
    const remaining = s.budget - feeSum;
    $('stats').innerHTML =
      summaryBox('Budget', inr(s.budget), s.topic || 'Open brief') +
      summaryBox('Allocated fees', inr(feeSum), current.picks.length + ' post' + (current.picks.length === 1 ? '' : 's')) +
      summaryBox('Predicted views', short(current.views), 'Sum of post medians · not reach') +
      summaryBox('Unallocated', inr(remaining), remaining >= 0 ? 'Held in reserve' : 'Over budget');

    $('briefLabel').textContent = 'Question or revise this plan';
    $('formHint').textContent = (s.topic || 'Open brief') + ' · ' + (s.approved ? 'Approved' : 'Draft');
    $('formNote').textContent = 'Try: “Cut the budget by 20%, keep C1259, and show me an alternative.”';
    $('send').textContent = 'Send request';
    $('brief').value = '';
    $('brief').placeholder = 'e.g. Exclude C1259 and cut the budget to ₹6 lakh';

    const alts = pool
      .filter(c => !current.picks.some(p => p.id === c.id) && !s.blocked.includes(c.id))
      .sort((a, b) => P.affinity(b, s.topic) - P.affinity(a, s.topic) || P.value(b, s.topic) - P.value(a, s.topic));
    alt = alts[0] || current.picks[0];
    $('compare').hidden = !alt;
    if (alt) $('compare').textContent = 'Why not ' + alt.id + '?';

    $('picks').innerHTML = current.picks.map(c => {
      const feeSrc = c.feeSource || 'Simulated archive formula';
      const feeDt = c.feeDate || baseModel.asOf;
      const simTag = c.isSimulated !== false ? ' · simulated' : '';
      return '<tr>' +
        '<td><strong>' + escape(c.id) + (c.name && c.name !== c.id ? ' (' + escape(c.name) + ')' : '') + '</strong><small>' + escape(c.topic) + '</small></td>' +
        '<td><strong>' + inr(c.price) + '</strong><small>' + escape(feeSrc) + ' · ' + escape(feeDt) + simTag + '</small></td>' +
        '<td><strong>' + num(c.median) + '</strong><small>80% range: ' + num(c.low) + ' – ' + num(c.high) + '</small><small>Recent avg: ' + num(c.recent) + '</small></td>' +
        '<td>' + reasonCell(c) + '</td>' +
      '</tr>';
    }).join('');

    $('empty').hidden = current.picks.length > 0;
    $('empty').textContent = s.budget === 0
      ? 'Budget is ₹0, so no paid post is booked. Raise the budget to see eligible recommendations.'
      : 'No eligible post fits this brief and budget. Increase the budget, remove an exclusion, change the topic, or request a specific creator.';

    const selected = current.picks[0];
    const m = baseModel.metrics || {};
    const rep = m.replay || {};
    $('agents').innerHTML =
      '<div><h3>Trend Scout</h3><p>' + escape(selected
        ? `${selected.topic} appearances changed ${Math.round(selected.trend * 100)}% across the last two 28-day windows. Momentum adjusts value by at most ±10%.`
        : 'Topic frequency is compared across two preceding 28-day windows (smoothed, capped ±10%).') + '</p></div>' +
      '<div><h3>Influencer Intel</h3><p>' + escape(selected
        ? `${selected.id}: ${num(selected.median)} predicted median vs ${num(selected.recent)} recent avg. On 1,571 held-out posts, overall MAE was ${num(m.modelMAE)} vs ${num(m.recentMAE)} for recent average (viral top-10% skew).`
        : `Overall held-out MAE: ${num(m.modelMAE)} (model) vs ${num(m.recentMAE)} (recent avg). Coverage: ${Math.round((m.coverage || 0) * 1000) / 10}%.`) + '</p></div>' +
      '<div><h3>Campaign Auditor</h3><p>' + escape(
        `Thin histories (<6 posts) get 0.70×; volatile histories get 0.80×. Archive fees are simulated; imported CSV quotes preserve source & date. Never infers demographics from creator names. 6-week 7-account replay: model ${(rep.modelViews / 1e6).toFixed(2)}M vs followers ${(rep.followerViews / 1e6).toFixed(2)}M vs recent avg ${(rep.recentViews / 1e6).toFixed(2)}M.`
      ) + '</p></div>';

    renderVersionsList();

    const hist = Array.isArray(s.history) ? s.history : [];
    $('historyBox').hidden = hist.length === 0;
    $('historyCount').textContent = String(hist.length);
    $('historyList').innerHTML = hist.slice().reverse().map(item =>
      '<li><div class="turnRole">Manager · ' + escape(item.engine || 'Offline parser') + '</div>' +
      '<div>“' + escape(item.user) + '”</div>' +
      '<div class="turnReply"><strong>' + escape(item.title) + ':</strong> ' + escape(item.reply) + '</div></li>'
    ).join('');

    $('approve').disabled = s.approved || current.picks.length === 0;
    $('approve').textContent = s.approved ? 'Plan approved' : 'Approve plan';
    $('approval').hidden = !s.approved;
    if (s.approved) {
      $('approvalText').textContent = current.picks.length + ' post' + (current.picks.length === 1 ? '' : 's') +
        ' approved for ' + inr(feeSum) + ' (unallocated ' + inr(remaining) + ')' +
        (serverOnline && viewingVersionNum ? ` · Frozen snapshot v${viewingVersionNum}` : '') +
        '. Any later edit creates a new draft requiring re-approval.';
    }

    renderAlternative();
  }

  function applyBudgetOp(budget, op) {
    if (op.type === 'set_budget') return op.amount;
    if (op.type === 'scale_budget') return Math.floor(budget * op.factor);
    if (op.type === 'adjust_budget_pct') return Math.max(0, Math.round(budget * (1 + op.pct / 100)));
    if (op.type === 'adjust_budget_delta') return budget + op.delta;
    return budget;
  }

  function buildNextState(baseState, operations) {
    let next = {
      ...baseState,
      blocked: [...baseState.blocked],
      pinned: [...baseState.pinned],
      notices: Array.isArray(baseState.notices) ? [...baseState.notices] : [],
      approved: false,
      snapshotOverride: null,
    };
    const changeLog = [];
    for (const op of operations) {
      if (op.type === 'exclude_creator') {
        next.pinned = next.pinned.filter(id => id !== op.id);
        if (!next.blocked.includes(op.id)) next.blocked.push(op.id);
        changeLog.push(`excluded ${op.id}`);
      } else if (op.type === 'include_creator') {
        next.blocked = next.blocked.filter(id => id !== op.id);
        if (!next.pinned.includes(op.id)) next.pinned.push(op.id);
        changeLog.push(`required ${op.id}`);
      } else if (op.type === 'unexclude_creator') {
        next.blocked = next.blocked.filter(id => id !== op.id);
        changeLog.push(`unblocked ${op.id}`);
      } else if (op.type === 'unpin_creator') {
        next.pinned = next.pinned.filter(id => id !== op.id);
        changeLog.push(`unpinned ${op.id}`);
      } else if (['set_budget', 'scale_budget', 'adjust_budget_pct', 'adjust_budget_delta'].includes(op.type)) {
        const updated = applyBudgetOp(next.budget, op);
        if (!Number.isSafeInteger(updated) || updated < 0) {
          return { ok: false, error: `Resulting budget (${updated}) is invalid. Enter a non-negative rupee amount.` };
        }
        next.budget = updated;
        changeLog.push(`set budget to ${inr(updated)}`);
      } else if (op.type === 'set_topic') {
        next.topic = op.topic;
        if (op.note) next.notices = [...new Set([...next.notices.filter(n => !n.includes('snapshot has no active')), op.note])];
        changeLog.push(`switched topic to ${op.topic || 'Open brief'}`);
      } else if (op.type === 'reset_filters') {
        next.blocked = [];
        next.pinned = [];
        changeLog.push('cleared all exclusions and required bookings');
      }
    }
    const plan = evaluate(next);
    if (!plan) {
      const pinnedCost = next.pinned.reduce((s, id) => s + (byId(id)?.price || 0), 0);
      return {
        ok: false,
        error: `Required booking${next.pinned.length === 1 ? '' : 's'} (${next.pinned.join(', ')}) cost ${inr(pinnedCost)}, which exceeds the requested ${inr(next.budget)} budget. Raise the budget to at least ${inr(pinnedCost)} or unpin a creator.`,
      };
    }
    return { ok: true, nextState: next, plan, changeLog };
  }

  async function saveNewVersionServer(nextState, summary, historyEntry, engine) {
    const camp = await api(`/api/campaigns/${activeCampaign.id}/versions`, {
      method: 'POST',
      body: JSON.stringify({
        budget: nextState.budget,
        topic: nextState.topic,
        audience: nextState.audience || '',
        blocked: nextState.blocked,
        pinned: nextState.pinned,
        notices: nextState.notices || [],
        changeSummary: summary,
        engine,
        historyEntry,
      }),
    });
    syncStateFromCampaign(camp);
    await refreshCampaignList();
  }

  async function refreshCampaignList() {
    if (!serverOnline || !activeWorkspace) return;
    const data = await api('/api/campaigns');
    campaigns = data.campaigns || [];
    renderWorkspaceBar();
  }

  async function approve(userText = 'Approve plan') {
    if (!state || !current || !current.picks.length) {
      message('No posts to approve', 'Build a plan with at least one eligible creator before approving.', 'warn');
      return;
    }
    if (state.approved) {
      message('Already approved', 'This version is already approved. Any edit creates a new draft version requiring re-approval.', 'info');
      return;
    }
    pendingAlternative = null;
    const feeSum = current.picks.reduce((s, c) => s + c.price, 0);
    const body = `${current.picks.map(c => c.id).join(', ')} · ${inr(feeSum)} allocated (${inr(state.budget - feeSum)} unallocated).`;
    if (serverOnline && activeCampaign) {
      const camp = await api(`/api/campaigns/${activeCampaign.id}/approve`, {
        method: 'POST',
        body: JSON.stringify({ versionNum: viewingVersionNum, approvedBy: 'Campaign Manager', note: userText }),
      });
      syncStateFromCampaign(camp, viewingVersionNum);
      await refreshCampaignList();
    } else {
      state.approved = true;
      logTurn(userText, 'Plan approved', body, state.engine);
      persistLocal();
    }
    render();
    message('Plan approved', body + (serverOnline ? ` Saved as approved snapshot v${viewingVersionNum}.` : ' Saved locally; download the JSON record below.'), 'ok');
    $('approval').scrollIntoView({ block: 'nearest' });
  }

  function showCreatorComparison(creator, userText) {
    if (!creator) {
      message('Which creator?', 'Provide an available creator ID or click the suggested comparison button.', 'warn');
      return;
    }
    const inPlan = current.picks.some(p => p.id === creator.id);
    const info = P.explainCreator(creator, state.topic, state.pinned.includes(creator.id));
    if (inPlan) {
      const body = `${creator.topic} · fee ${inr(creator.price)} (${creator.feeSource}, ${creator.feeDate}) · ${num(creator.median)} predicted median views (80% range ${num(creator.low)}–${num(creator.high)}) vs ${num(creator.recent)} recent avg. ${info.note}`;
      logTurn(userText, `Why ${creator.id} is in the plan`, body, state.engine);
      persistLocal(); render();
      message(`Why ${creator.id} is in the plan`, body, 'info');
      return;
    }
    const altNext = {
      ...state,
      approved: false,
      snapshotOverride: null,
      blocked: state.blocked.filter(id => id !== creator.id),
      pinned: [...new Set([...state.pinned, creator.id])],
    };
    const forced = evaluate(altNext);
    if (!forced) {
      const body = `${creator.id} (${creator.topic}, ${inr(creator.price)}) cannot fit alongside current required bookings under ${inr(state.budget)}.`;
      logTurn(userText, `Why not ${creator.id}?`, body, state.engine);
      persistLocal(); render();
      message(`Why not ${creator.id}?`, body, 'warn');
      return;
    }
    const diff = P.diff(current, forced);
    const desc = `${creator.topic} · fee ${inr(creator.price)} · ${num(creator.median)} predicted views (${info.fitLabel}, ${info.trendLabel}, ${info.riskLabel}). ` +
      (diff.removed.length ? `Including it replaces ${diff.removed.map(c => c.id).join(', ')}. ` : 'Including it uses reserve budget. ') +
      'Current draft is unchanged unless adopted.';
    pendingAlternative = { title: `Include ${creator.id} (counterfactual preview)`, description: desc, nextState: altNext, plan: forced };
    logTurn(userText, `Previewed: include ${creator.id}`, desc, state.engine);
    persistLocal(); render();
    message(`Why not ${creator.id}? (Draft unchanged)`, 'Review the hypothetical alternative below or click Side-by-side.', 'info');
  }

  function answerQuestion(parsed, userText) {
    const qt = parsed.questionType;
    const engineLabel = parsed.engine + (parsed.llmFallbackReason ? ` (${parsed.llmFallbackReason})` : '');
    let title = 'Plan stays in draft';
    let body = '';
    if (qt === 'how_to_approve') {
      title = 'How to approve this plan';
      body = 'Review the creator mix, fee sources/dates, predicted day-two views, and limitations below. When ready, click “Approve plan” or send an explicit command such as “Approve this plan.” The plan remains in draft until explicitly approved. Any edit after approval creates a new draft version.';
    } else if (qt === 'stay_draft') {
      title = 'Kept in draft (not approved)';
      body = state.approved
        ? 'This version was previously approved. Your message did not request an edit or revocation.'
        : 'Understood — no approval was applied. The plan remains in draft until explicitly approved.';
    } else if (qt === 'why_creator') {
      const targetId = parsed.questionCreators[0] || alt?.id;
      showCreatorComparison(targetId ? byId(targetId) : null, userText);
      return;
    } else if (qt === 'risks') {
      title = 'Risks and limitations';
      body = '1) The archive contains only videos that trended in India (2017–2018); ordinary uploads are omitted. 2) Archive fees are simulated; imported CSV quotes preserve source & date. 3) No audience demographics, unique reach, or sales data exist. 4) On 1,571 held-out posts, overall MAE was 479,795 vs 469,035 for recent average due to viral top-10% skew. 5) 80% ranges are calibrated per post, not as a portfolio sum.';
      $('reasoning').open = true;
    } else if (qt === 'methodology') {
      title = 'How recommendations are calculated';
      body = 'Exact 0/1 knapsack maximizes utility = predicted median views × momentum (capped ±10%) × risk multiplier (steady 1.00×, volatile 0.80×, thin 0.70×) × topic fit (direct 1.00×, adjacent 0.35×). All calculations run in deterministic code.';
      $('reasoning').open = true;
    } else if (qt === 'creator_list') {
      title = 'Available creators';
      body = 'Open “Method & data” or the Import CSV tab to inspect all ' + pool.length + ' creators in this workspace.';
      $('method').showModal();
    } else if (qt === 'summary') {
      const feeSum = current.picks.reduce((s, c) => s + c.price, 0);
      title = 'Current plan summary';
      body = `Status: ${state.approved ? 'Approved' : 'Draft'} · Budget: ${inr(state.budget)} · Allocated: ${inr(feeSum)} · Unallocated: ${inr(state.budget - feeSum)} · Picks: ${current.picks.map(c => c.id).join(', ') || 'none'} · Predicted median sum: ${num(current.views)} views.`;
    } else {
      title = 'No changes applied';
      body = 'Treated as a question so the current draft was not changed. Ask about a creator, risks, or describe a specific revision.';
    }
    logTurn(userText, title, body, parsed.engine);
    persistLocal(); render();
    message(title, body, 'info', 'Engine: ' + engineLabel);
  }

  async function submit(rawText) {
    const text = String(rawText || '').trim();
    if (!text) return;
    const context = {
      hasPlan: Boolean(state),
      budget: state?.budget ?? null,
      topic: state?.topic ?? null,
      picks: current?.picks?.map(c => c.id) ?? [],
      blocked: state?.blocked ?? [],
      pinned: state?.pinned ?? [],
      approved: Boolean(state?.approved),
      availableTopics: topicList,
      availableCreators: creatorIds,
    };

    let parsed;
    let agentNote = '';
    if (serverOnline && activeCampaign && $('useAiToggle').checked && aiConfigured) {
      const r = await api(`/api/campaigns/${activeCampaign.id}/interpret`, {
        method: 'POST',
        body: JSON.stringify({ message: text, useAiAgent: true }),
      });
      parsed = r.parsed;
      if (r.agentMeta?.used) {
        agentNote = ` · AI ${r.agentMeta.provider}/${r.agentMeta.model} (${r.agentMeta.latencyMs}ms, ~$${r.agentMeta.estCostUsd})`;
      } else if (r.agentMeta?.fallbackReason) {
        agentNote = ` · Fallback: ${r.agentMeta.fallbackReason}`;
      }
    } else {
      parsed = await BL.interpretWithContext(text, context);
      if (parsed.llmFallbackReason) agentNote = ` · Fallback: ${parsed.llmFallbackReason}`;
    }
    const engineMeta = 'Engine: ' + parsed.engine + agentNote;

    if (parsed.kind === 'clarify') {
      const q = parsed.clarificationQuestion || 'Could you clarify what change you want?';
      if (state) { logTurn(text, 'Clarification needed (draft unchanged)', q, parsed.engine); persistLocal(); render(); }
      message('Clarification needed — plan unchanged', q, 'warn', engineMeta);
      return;
    }

    if (parsed.kind === 'new_brief') {
      pendingAlternative = null;
      const budgetOp = parsed.operations.find(o => o.type === 'set_budget');
      const requestedBudget = budgetOp ? budgetOp.amount : null;
      const finalBudget = requestedBudget !== null ? requestedBudget : (state?.budget ?? 1000000);
      const topicInfo = parsed.entities?.topicInfo || {};
      const notices = [];
      if (topicInfo.note) notices.push(topicInfo.note);
      if (parsed.entities?.audienceNote) notices.push(parsed.entities.audienceNote);
      if (topicInfo.topic === 'Beauty & style' && pool.filter(c => c.topic === 'Beauty & style').length <= 1) {
        notices.push('Only 1 direct Beauty & style creator is active; adjacent How-to and Lifestyle creators are eligible (0.35× fit).');
      }
      const creatorOps = parsed.operations.filter(o => o.type.endsWith('_creator'));
      const draftState = {
        goal: text,
        audience: parsed.entities?.ageRange?.raw || '',
        budget: finalBudget,
        topic: parsed.topic,
        blocked: [],
        pinned: [],
        approved: false,
        engine: parsed.engine,
        notices,
        history: [],
        snapshotOverride: null,
      };
      let builtState = draftState;
      if (creatorOps.length) {
        const built = buildNextState(draftState, creatorOps);
        if (!built.ok) { message('Cannot satisfy constraints', built.error, 'error', engineMeta); return; }
        builtState = built.nextState;
      }

      if (serverOnline) {
        const camp = await api('/api/campaigns', {
          method: 'POST',
          body: JSON.stringify({
            goal: text,
            title: (builtState.topic || 'Campaign') + ' · ' + inr(builtState.budget),
            audience: builtState.audience,
            explicitBudget: builtState.budget,
            explicitTopic: builtState.topic,
            blocked: builtState.blocked,
            pinned: builtState.pinned,
          }),
        });
        syncStateFromCampaign(camp);
        await refreshCampaignList();
      } else {
        state = builtState;
        current = evaluate(state);
        logTurn(text, 'Initial draft created', `${current.picks.length} posts · ${inr(current.spend)} allocated.`, parsed.engine);
        persistLocal();
      }

      render();
      const bodyParts = [`${current.picks.length} eligible post${current.picks.length === 1 ? '' : 's'} for ${state.topic || 'open brief'} under ${inr(state.budget)}.`];
      if (parsed.entities?.ageRange) bodyParts.push(`Extracted age range (${parsed.entities.ageRange.raw}) separately from budget.`);
      if (!topicInfo.exact && topicInfo.note) bodyParts.push(topicInfo.note);
      message('First allocation (Draft)', bodyParts.join(' '), 'ok', engineMeta);
      return;
    }

    if (parsed.kind === 'hypothetical') {
      if (parsed.operations.length > 0) {
        const built = buildNextState(state, parsed.operations);
        if (!built.ok) {
          logTurn(text, 'Preview infeasible (draft unchanged)', built.error, parsed.engine);
          persistLocal(); render();
          message('Alternative does not fit (Draft unchanged)', built.error, 'warn', engineMeta);
          return;
        }
        pendingAlternative = {
          title: 'What if: ' + built.changeLog.join(' and '),
          description: `Preview applying ${built.changeLog.join(', ')}. Saved draft stays unchanged until you explicitly adopt.`,
          nextState: built.nextState,
          plan: built.plan,
        };
        logTurn(text, 'Preview generated (draft unchanged)', pendingAlternative.description, parsed.engine);
        persistLocal(); render();
        message('Alternative scenario ready (Draft unchanged)', 'Compare below or open the Compare tab. Saved draft is untouched.', 'info', engineMeta);
        return;
      }
      if (parsed.questionCreators.length > 0) {
        showCreatorComparison(byId(parsed.questionCreators[0]), text);
        return;
      }
    }

    if (parsed.kind === 'question') {
      answerQuestion(parsed, text);
      return;
    }

    if (parsed.kind === 'approve') {
      await approve(text);
      return;
    }

    if (parsed.kind === 'edit') {
      const wasApproved = state.approved;
      const before = current;
      const built = buildNextState(state, parsed.operations);
      if (!built.ok) {
        logTurn(text, 'Edit rejected (draft unchanged)', built.error, parsed.engine);
        persistLocal(); render();
        message('Cannot apply requested changes — plan unchanged', built.error, 'error', engineMeta);
        return;
      }
      if (parsed.entities?.audienceNote && !built.nextState.notices.includes(parsed.entities.audienceNote)) {
        built.nextState.notices.push(parsed.entities.audienceNote);
      }
      built.nextState.engine = parsed.engine;
      pendingAlternative = null;
      const diff = P.diff(before, built.plan);
      const summaryParts = [`Applied: ${built.changeLog.join(', ')}.`];
      if (diff.removed.length) summaryParts.push(`Removed: ${diff.removed.map(c => c.id).join(', ')}.`);
      if (diff.added.length) summaryParts.push(`Added: ${diff.added.map(c => c.id).join(', ')}.`);
      summaryParts.push(`${built.plan.picks.length} posts · ${inr(built.plan.spend)} allocated · ${inr(built.nextState.budget - built.plan.spend)} remaining.`);
      if (wasApproved) summaryParts.push('Plan returned to draft and must be approved again.');
      if (parsed.noteAfterEdit) summaryParts.push(parsed.noteAfterEdit);
      const body = summaryParts.join(' ');

      if (serverOnline && activeCampaign) {
        await saveNewVersionServer(built.nextState, built.changeLog.join(', '), { user: text, title: 'Revised draft', reply: body, engine: parsed.engine }, parsed.engine);
      } else {
        state = built.nextState;
        logTurn(text, 'Plan revised (Draft)', body, parsed.engine);
        persistLocal();
      }
      render();
      message(wasApproved ? 'Plan revised — returned to draft' : 'Plan revised (Draft)', body, 'ok', engineMeta);
    }
  }

  // ===== COMPARE VIEW =====
  function buildPlainTradeoff(planA, budgetA, planB, budgetB) {
    const dSpend = planB.spend - planA.spend;
    const dViews = planB.views - planA.views;
    const dRem = (budgetB - planB.spend) - (budgetA - planA.spend);
    const diff = P.diff(planA, planB);
    const parts = [];
    if (dSpend < 0) parts.push(`Plan B saves ${inr(Math.abs(dSpend))} in fees`);
    else if (dSpend > 0) parts.push(`Plan B spends ${inr(dSpend)} more in fees`);
    else parts.push('Both plans spend the same total fees');
    if (dViews < 0) parts.push(`with ${short(Math.abs(dViews))} fewer predicted median views (${Math.round((dViews / Math.max(1, planA.views)) * 100)}%)`);
    else if (dViews > 0) parts.push(`for ${short(dViews)} more predicted median views (+${Math.round((dViews / Math.max(1, planA.views)) * 100)}%)`);
    else parts.push('with identical predicted median views');
    if (diff.removed.length || diff.added.length) {
      const swap = [];
      if (diff.removed.length) swap.push(`drops ${diff.removed.map(c => `${c.id} (${c.risk})`).join(', ')}`);
      if (diff.added.length) swap.push(`adds ${diff.added.map(c => `${c.id} (${c.risk})`).join(', ')}`);
      parts.push(`and ${swap.join(' / ')}`);
    }
    return parts.join(' ') + `. Remaining unallocated budget changes by ${signedInr(dRem)}.`;
  }

  function getCompareOptionData(key) {
    if (key === 'preview' && pendingAlternative) {
      return { label: pendingAlternative.title, budget: pendingAlternative.nextState.budget, snapshot: pendingAlternative.plan, isPreview: true };
    }
    if (key.startsWith('v:') && activeCampaign) {
      const vn = Number(key.slice(2));
      const v = activeCampaign.versions.find(x => x.versionNum === vn);
      if (v) return { label: `Version v${v.versionNum} (${v.status})`, budget: v.budget, snapshot: v.snapshot, isPreview: false, versionNum: vn };
    }
    if (key === 'current' && state && current) {
      return { label: `Current plan${viewingVersionNum ? ' (v' + viewingVersionNum + ')' : ''}`, budget: state.budget, snapshot: current, isPreview: false };
    }
    return null;
  }

  function renderCompCard(el, data) {
    const s = data.snapshot;
    const lowSum = s.lowSum ?? s.picks.reduce((a, c) => a + c.low, 0);
    const highSum = s.highSum ?? s.picks.reduce((a, c) => a + c.high, 0);
    el.innerHTML =
      `<h3>${escape(data.label)}</h3>` +
      `<div class="compStats">` +
      `<dl><dt>Budget</dt><dd>${inr(data.budget)}</dd></dl>` +
      `<dl><dt>Total fees</dt><dd>${inr(s.spend)}</dd></dl>` +
      `<dl><dt>Remaining</dt><dd>${inr(data.budget - s.spend)}</dd></dl>` +
      `<dl><dt>Expected views</dt><dd>${short(s.views)}</dd></dl>` +
      `</div>` +
      `<div style="font-size:0.82rem;color:#486073;margin-bottom:8px;">Sum of per-post 80% ranges: <strong>${short(lowSum)} – ${short(highSum)}</strong></div>` +
      `<div class="miniTable"><table><thead><tr><th>Creator</th><th>Topic</th><th>Fee</th><th>Views</th></tr></thead><tbody>` +
      (s.picks.length ? s.picks.map(c => `<tr><td><strong>${escape(c.id)}</strong></td><td>${escape(c.topic)}</td><td>${inr(c.price)}</td><td>${short(c.median)}</td></tr>`).join('') : '<tr><td colspan="4">No posts selected</td></tr>') +
      `</tbody></table></div>`;
  }

  function renderCompareView() {
    if (!state || !current) {
      $('compareEmpty').hidden = false;
      $('compareBody').hidden = true;
      return;
    }
    $('compareEmpty').hidden = true;
    $('compareBody').hidden = false;

    const optsA = [{ key: 'current', label: `Current plan${viewingVersionNum ? ' (v' + viewingVersionNum + ')' : ''}` }];
    const optsB = [];
    if (pendingAlternative) optsB.push({ key: 'preview', label: `Preview: ${pendingAlternative.title}` });
    if (serverOnline && activeCampaign) {
      for (const v of activeCampaign.versions) {
        const lbl = `v${v.versionNum} · ${v.status} · ${inr(v.budget)}`;
        optsA.push({ key: 'v:' + v.versionNum, label: lbl });
        optsB.push({ key: 'v:' + v.versionNum, label: lbl });
      }
    }
    if (!optsB.length) optsB.push({ key: 'current', label: 'Current plan (choose quick % alternative above)' });

    const prevA = $('compareBase').value;
    const prevB = $('compareTarget').value;
    $('compareBase').innerHTML = optsA.map(o => `<option value="${escape(o.key)}">${escape(o.label)}</option>`).join('');
    $('compareTarget').innerHTML = optsB.map(o => `<option value="${escape(o.key)}">${escape(o.label)}</option>`).join('');
    if (optsA.some(o => o.key === prevA)) $('compareBase').value = prevA;
    if (optsB.some(o => o.key === prevB)) $('compareTarget').value = prevB;
    else if (pendingAlternative) $('compareTarget').value = 'preview';

    const A = getCompareOptionData($('compareBase').value) || getCompareOptionData('current');
    const B = getCompareOptionData($('compareTarget').value) || A;
    if (!A || !B) return;

    $('tradeoffBanner').innerHTML = '<strong>Trade-off summary:</strong> ' + escape(buildPlainTradeoff(A.snapshot, A.budget, B.snapshot, B.budget));
    renderCompCard($('compCardA'), A);
    renderCompCard($('compCardB'), B);
    const diff = P.diff(A.snapshot, B.snapshot);
    $('compDiffBox').innerHTML =
      `<strong>Creator changes (A → B):</strong> ` +
      `Added: ${diff.added.length ? escape(diff.added.map(c => c.id).join(', ')) : 'None'} · ` +
      `Removed: ${diff.removed.length ? escape(diff.removed.map(c => c.id).join(', ')) : 'None'} · ` +
      `Kept: ${diff.kept.length ? escape(diff.kept.map(c => c.id).join(', ')) : 'None'} · ` +
      `Fee Δ: <strong>${signedInr(diff.spendDelta)}</strong> · View Δ: <strong>${signedNum(diff.viewsDelta)}</strong>`;
    $('adoptFromCompare').hidden = !B.isPreview;
  }

  // ===== IMPORT CSV VIEW =====
  async function renderRosterSummary() {
    if (!serverOnline) {
      $('currentRosterSummary').innerHTML = '<div class="notice">CSV persistence requires running <code>node server.mjs</code>. Open this app via the local agency server to import and store rosters per client workspace.</div>';
      return;
    }
    const data = await api('/api/creators');
    setPool(data.creators);
    if (activeWorkspace) {
      activeWorkspace.creatorCount = data.creators.length;
      const wsEntry = workspaces.find(w => w.id === activeWorkspace.id);
      if (wsEntry) wsEntry.creatorCount = data.creators.length;
      renderWorkspaceBar();
    }
    const imported = data.creators.filter(c => c.feeSource !== 'Simulated archive formula');
    $('currentRosterSummary').innerHTML =
      `<h3>Current workspace roster (${data.creators.length} creators · ${imported.length} imported · ${data.postsCount} imported posts)</h3>` +
      `<div class="tablebox"><table><thead><tr><th>Creator ID</th><th>Name</th><th>Topic</th><th>Fee</th><th>Fee source &amp; date</th><th>Demographics</th></tr></thead><tbody>` +
      data.creators.slice(0, 12).map(c =>
        `<tr><td><strong>${escape(c.id)}</strong></td><td>${escape(c.name || c.id)}</td><td>${escape(c.topic)}</td><td>${inr(c.price)}</td>` +
        `<td>${escape(c.feeSource)} · ${escape(c.feeDate)}</td><td><small>Not inferred</small></td></tr>`
      ).join('') +
      `</tbody></table></div>` +
      (data.creators.length > 12 ? `<small class="footnote">Showing first 12 of ${data.creators.length} creators. All imported quotes are immediately usable in Plan &amp; Compare.</small>` : '');
  }

  // ===== RESULTS & EVALUATION VIEW =====
  async function renderResultsView() {
    // 1. Campaign actuals section
    if (!serverOnline || !activeCampaign) {
      $('resultsNoCamp').hidden = false;
      $('resultsForm').hidden = true;
      $('resultsComparison').hidden = true;
    } else {
      const targetNum = activeCampaign.approvedVersionNum || activeCampaign.currentVersionNum;
      const v = activeCampaign.versions.find(x => x.versionNum === targetNum);
      $('resultsNoCamp').hidden = true;
      $('resultsForm').hidden = false;
      $('resultsMeta').innerHTML = `Tracking against <strong>${activeCampaign.approvedVersionNum ? 'APPROVED' : 'DRAFT'} v${v.versionNum}</strong> · Forecast spend ${inr(v.snapshot.spend)} · Forecast views ${num(v.snapshot.views)} · ${v.snapshot.picks.length} posts`;
      if (!$('reportedDate').value) $('reportedDate').value = new Date().toISOString().slice(0, 10);
      if (!$('actualPosts').value) $('actualPosts').value = String(v.snapshot.picks.length);

      const saved = activeCampaign.results || [];
      if (saved.length) {
        const latest = saved[0];
        const fSpend = v.snapshot.spend;
        const fViews = v.snapshot.views;
        const spendDiff = latest.actualSpend - fSpend;
        const viewDiff = latest.actualViews - fViews;
        const fCpm = fViews > 0 ? (fSpend / fViews) * 1000 : 0;
        const aCpm = latest.actualViews > 0 ? (latest.actualSpend / latest.actualViews) * 1000 : 0;
        const lowSum = v.snapshot.lowSum ?? v.snapshot.picks.reduce((a, c) => a + c.low, 0);
        const highSum = v.snapshot.highSum ?? v.snapshot.picks.reduce((a, c) => a + c.high, 0);
        const inRange = latest.actualViews >= lowSum && latest.actualViews <= highSum;
        $('resultsComparison').hidden = false;
        $('resultsComparison').innerHTML =
          `<div class="stats">` +
          summaryBox('Actual spend', inr(latest.actualSpend), `vs ${inr(fSpend)} (${signedInr(spendDiff)})`) +
          summaryBox('Actual views', short(latest.actualViews), `vs ${short(fViews)} (${signedNum(viewDiff)})`) +
          summaryBox('Actual CPM (₹/1k)', '₹' + aCpm.toFixed(1), `Forecast: ₹${fCpm.toFixed(1)}`) +
          summaryBox('Range check', inRange ? 'Inside sum' : 'Outside sum', `${short(lowSum)} – ${short(highSum)}`) +
          `</div>` +
          `<small class="footnote">Reported ${escape(latest.reportedDate)} · ${escape(latest.notes || 'No notes')} · Range check compares against summed individual 80% intervals (illustrative, not a portfolio confidence interval).</small>`;
      } else {
        $('resultsComparison').hidden = true;
      }
    }

    // 2. Held-out model vs recent-average evaluation
    if (!evaluationData && serverOnline) {
      try { evaluationData = await api('/api/evaluation'); } catch {}
    }
    if (evaluationData?.heldout) {
      $('evalSummaryText').textContent = evaluationData.plainSummary;
      const h = evaluationData.heldout;
      const slices = [
        ['All held-out posts', h.overall],
        ['Bottom 50% actual views', h.bottom50],
        ['Middle 40% actual views', h.middle40],
        ['Top 10% viral tail', h.top10Viral],
      ];
      $('evalTableBody').innerHTML = slices.map(([label, s]) =>
        `<tr><td><strong>${escape(label)}</strong></td><td>${s.count}</td><td>${num(s.modelMAE)}</td><td>${num(s.recentMAE)}</td>` +
        `<td>${num(s.modelMedAE)}</td><td>${num(s.recentMedAE)}</td><td>${s.modelLogMAE}</td><td>${s.recentLogMAE}</td>` +
        `<td><span class="chip ${s.winner === 'Trained model' ? 'ok' : 'warn'}">${escape(s.winner)}</span></td></tr>`
      ).join('');
    } else {
      const m = baseModel.metrics || {};
      const diag = m.diagnostics || {};
      $('evalSummaryText').textContent = 'Run via node server.mjs to load full per-slice evaluation from research/heldout_predictions.csv.';
      $('evalTableBody').innerHTML = `<tr><td><strong>All held-out posts</strong></td><td>${m.test || 0}</td><td>${num(m.modelMAE)}</td><td>${num(m.recentMAE)}</td><td>${num(diag.modelMedAE)}</td><td>${num(diag.recentMeanMedAE)}</td><td>${diag.modelLogMAE}</td><td>${diag.recentMeanLogMAE}</td><td><span class="chip warn">Recent average</span></td></tr>`;
    }
  }

  // ===== METHOD MODAL =====
  function renderMethodModal() {
    const m = baseModel.metrics || {};
    const rep = m.replay || {};
    const diag = m.diagnostics || {};
    const creatorRows = [...pool]
      .sort((a, b) => a.topic.localeCompare(b.topic) || a.id.localeCompare(b.id))
      .map(c =>
        '<tr><td>' + escape(c.id) + '</td><td>' + escape(c.topic) + '</td><td>' + inr(c.price) +
        '</td><td>' + escape(c.feeSource || 'Simulated') + '</td><td>' + num(c.median) + '</td><td>' + escape(c.risk) + '</td></tr>'
      ).join('');

    $('methodBody').innerHTML =
      '<h3>Planning snapshot · ' + escape(baseModel.asOf) + '</h3>' +
      '<p>' + num(m.posts) + ' trending videos from ' + num(m.creators) + ' anonymized accounts (India YouTube CC0). Target is views observed two UTC calendar dates after upload, conditional on trending. <strong>No audience demographics, unique reach, or sales data exist.</strong></p>' +
      '<h3>Chronological holdout &amp; replay</h3>' +
      '<p>On ' + num(m.test) + ' later posts, linear MAE was ' + num(m.modelMAE) + ' (trained HGB) vs ' + num(m.recentMAE) + ' (recent avg). Coverage of the 80% range was ' + Math.round((m.coverage || 0) * 1000) / 10 + '%. 6-week 7-account replay (₹10L/wk): planner ' + (rep.modelViews / 1e6).toFixed(2) + 'M vs recent avg ' + (rep.recentViews / 1e6).toFixed(2) + 'M vs most-followed ' + (rep.followerViews / 1e6).toFixed(2) + 'M.</p>' +
      '<h3>Active workspace creators (' + pool.length + ')</h3>' +
      '<div class="miniTable"><table><thead><tr><th>ID</th><th>Topic</th><th>Fee</th><th>Source</th><th>Median views</th><th>Risk</th></tr></thead><tbody>' + creatorRows + '</tbody></table></div>';
  }

  // ===== WORKSPACE SWITCHING =====
  async function selectWorkspace(wsId) {
    const ws = workspaces.find(w => w.id === wsId) || workspaces[0];
    if (!ws) return;
    activeWorkspace = ws;
    try { localStorage.setItem(wsStorageKey, ws.workspaceToken); } catch {}
    pendingAlternative = null;
    activeCampaign = null;
    state = null;
    current = null;
    viewingVersionNum = null;

    const cData = await api('/api/creators');
    setPool(cData.creators);
    await refreshCampaignList();

    const savedCampId = (() => { try { return localStorage.getItem(campStorageKey); } catch { return null; } })();
    const matchCamp = campaigns.find(c => c.id === savedCampId);
    if (matchCamp) {
      const full = await api(`/api/campaigns/${matchCamp.id}`);
      syncStateFromCampaign(full);
    }
    renderMethodModal();
    render();
  }

  // ===== EVENT WIRING =====
  document.querySelectorAll('.tab').forEach(btn => {
    btn.onclick = () => switchTab(btn.dataset.tab);
  });

  $('form').onsubmit = async e => {
    e.preventDefault();
    const send = $('send');
    send.disabled = true;
    try {
      await submit($('brief').value);
    } catch (err) {
      message('Request error', err?.message || 'Unexpected error', 'error');
    } finally {
      send.disabled = false;
    }
  };

  const shortcut = t => { $('brief').value = t; $('form').requestSubmit(); };
  $('compare').onclick = () => alt && shortcut('Why not ' + alt.id + '?');
  $('revise').onclick = () => shortcut('What if we cut the budget in half?');
  $('cutSix').onclick = () => shortcut('Cut the budget to ₹6 lakh');
  $('openCompareTab').onclick = () => switchTab('compare');
  $('openAltCompare').onclick = () => switchTab('compare');
  $('backToPlanBtn').onclick = () => switchTab('plan');
  $('explain').onclick = () => shortcut('Explain the risks');
  $('approve').onclick = () => approve('Approve plan');

  async function adoptPendingAlternative() {
    if (!pendingAlternative) return;
    const wasApproved = state?.approved;
    const label = pendingAlternative.title;
    const ns = { ...pendingAlternative.nextState, approved: false, snapshotOverride: null };
    pendingAlternative = null;
    if (serverOnline && activeCampaign) {
      await saveNewVersionServer(ns, 'Adopted: ' + label, { user: 'Adopted alternative: ' + label, title: 'Alternative adopted (Draft)', reply: 'Created new draft version.', engine: ns.engine }, ns.engine);
    } else {
      state = ns;
      logTurn('Adopted alternative: ' + label, 'Alternative adopted (Draft)', 'Explicit approval is still required.', state.engine);
      persistLocal();
    }
    render();
    message(wasApproved ? 'Alternative adopted — returned to draft' : 'Alternative adopted (Draft)', 'Review and explicitly approve when ready.', 'ok');
  }

  $('adoptAlt').onclick = adoptPendingAlternative;
  $('adoptFromCompare').onclick = async () => { await adoptPendingAlternative(); switchTab('plan'); };
  $('dismissAlt').onclick = () => {
    pendingAlternative = null;
    renderAlternative();
    message('Kept current draft', 'Alternative dismissed with no changes.', 'info');
  };

  $('constraints').onclick = e => {
    const btn = e.target.closest('button[data-action]');
    if (!btn || !state) return;
    shortcut(btn.dataset.action === 'unblock' ? `Unblock ${btn.dataset.id}` : `Unpin ${btn.dataset.id}`);
  };

  $('versionsList').onclick = e => {
    const openBtn = e.target.closest('button[data-open-ver]');
    const cmpBtn = e.target.closest('button[data-cmp-ver]');
    if (openBtn && activeCampaign) {
      syncStateFromCampaign(activeCampaign, Number(openBtn.dataset.openVer));
      render();
      message(`Opened version v${viewingVersionNum}`, state.approved ? 'Viewing frozen approved snapshot.' : 'Viewing saved draft version.', 'info');
    } else if (cmpBtn && activeCampaign) {
      switchTab('compare');
      $('compareTarget').value = 'v:' + cmpBtn.dataset.cmpVer;
      renderCompareView();
    }
  };

  $('reopenApprovedBtn').onclick = () => {
    if (!activeCampaign?.approvedVersionNum) return;
    syncStateFromCampaign(activeCampaign, activeCampaign.approvedVersionNum);
    render();
    message(`Reopened approved version v${viewingVersionNum}`, 'Showing the exact frozen approved snapshot.', 'ok');
  };

  $('buildQuickAlt').onclick = () => {
    if (!state || !current) return;
    const pct = Math.max(5, Math.min(90, Number($('quickAltPct').value) || 20));
    const nextBudget = Math.max(0, Math.round(state.budget * (1 - pct / 100)));
    const built = buildNextState(state, [{ type: 'set_budget', amount: nextBudget }]);
    if (!built.ok) { message('Alternative does not fit', built.error, 'warn'); return; }
    pendingAlternative = {
      title: `Lower budget (−${pct}% → ${inr(nextBudget)})`,
      description: `Read-only ${pct}% budget reduction preview. Current draft unchanged.`,
      nextState: built.nextState,
      plan: built.plan,
    };
    renderCompareView();
    $('compareTarget').value = 'preview';
    renderCompareView();
  };

  $('compareBase').onchange = renderCompareView;
  $('compareTarget').onchange = renderCompareView;

  // CSV Import Handlers
  $('importFile').onchange = async e => {
    const f = e.target.files?.[0];
    if (!f) return;
    $('importText').value = await f.text();
  };

  $('loadSampleBtn').onclick = async () => {
    const type = $('importType').value;
    const file = type === 'posts' ? '/samples/sample_posts.csv' : '/samples/sample_creators.csv';
    try {
      const res = await fetch(file);
      $('importText').value = await res.text();
    } catch {
      message('Sample unavailable', 'Run via node server.mjs to fetch sample CSV files.', 'warn', '', 'importFeedback');
    }
  };

  $('previewImportBtn').onclick = async () => {
    if (!serverOnline) { message('Server required', 'Start with node server.mjs to preview and save CSV imports.', 'warn', '', 'importFeedback'); return; }
    const importType = $('importType').value;
    const csvText = $('importText').value;
    try {
      const prev = await api('/api/import/preview', { method: 'POST', body: JSON.stringify({ importType, csvText }) });
      lastImportPreview = { importType, csvText, preview: prev };
      if (!prev.ok) {
        $('importPreviewBox').hidden = true;
        message('Invalid CSV header', prev.error, 'error', '', 'importFeedback');
        return;
      }
      $('importPreviewBox').hidden = false;
      $('importSummaryStats').innerHTML =
        summaryBox('Total rows', String(prev.summary.total)) +
        summaryBox('Valid (importable)', String(prev.summary.valid), prev.summary.warning + ' with warnings') +
        summaryBox('Duplicates', String(prev.summary.duplicate), 'Skipped') +
        summaryBox('Invalid', String(prev.summary.invalid), 'Rejected');
      $('importPreviewRows').innerHTML = prev.rows.map(r => {
        const chipCls = r.status === 'valid' ? 'ok' : r.status === 'warning' ? 'warn' : 'err';
        const n = r.normalized;
        const idCol = importType === 'roster'
          ? `<strong>${escape(n.creatorId)}</strong><small>${escape(n.creatorName)} · ${escape(n.topic)}</small>`
          : `<strong>${escape(n.postId)}</strong><small>${escape(n.creatorId)} · ${escape(n.topic)}</small>`;
        const valCol = importType === 'roster' ? inr(n.price) : num(n.views) + ' views';
        const srcCol = importType === 'roster' ? `${escape(n.feeSource)}<small>${escape(n.feeDate)}</small>` : `${escape(n.publishedDate)} → ${escape(n.observedDate)}`;
        const flags = [...r.issues.map(i => `<span class="chip err">${escape(i)}</span>`), ...r.warnings.map(w => `<span class="chip warn">${escape(w)}</span>`)].join(' ') || '<span class="chip ok">Ready</span>';
        return `<tr><td>${r.line}</td><td><span class="chip ${chipCls}">${escape(r.status)}</span></td><td>${idCol}</td><td>${valCol}</td><td>${srcCol}</td><td>${flags}</td></tr>`;
      }).join('');
      $('commitImportBtn').disabled = prev.summary.valid === 0;
      $('importCommitNote').textContent = prev.privacyNotice || 'Only valid & warning rows will be committed.';
      message('Preview ready', `${prev.summary.valid} importable, ${prev.summary.duplicate} duplicate(s), ${prev.summary.invalid} invalid row(s). Nothing saved yet.`, 'info', '', 'importFeedback');
    } catch (err) {
      message('Preview failed', err.message, 'error', '', 'importFeedback');
    }
  };

  $('commitImportBtn').onclick = async () => {
    if (!lastImportPreview) return;
    try {
      const res = await api('/api/import/commit', {
        method: 'POST',
        body: JSON.stringify({
          importType: lastImportPreview.importType,
          csvText: lastImportPreview.csvText,
          filename: $('importFile').files?.[0]?.name || `${lastImportPreview.importType}.csv`,
        }),
      });
      message('Import committed', `Saved ${res.importedCount} valid row(s) (${res.summary.duplicate} duplicate skipped, ${res.summary.invalid} invalid rejected). Fee sources and dates preserved; no demographics inferred from names.`, 'ok', '', 'importFeedback');
      $('importPreviewBox').hidden = true;
      lastImportPreview = null;
      await renderRosterSummary();
      await refreshCampaignList();
    } catch (err) {
      message('Commit failed', err.message, 'error', '', 'importFeedback');
    }
  };

  // Results Entry
  $('resultsForm').onsubmit = async e => {
    e.preventDefault();
    if (!serverOnline || !activeCampaign) return;
    try {
      const targetNum = activeCampaign.approvedVersionNum || activeCampaign.currentVersionNum;
      const camp = await api(`/api/campaigns/${activeCampaign.id}/results`, {
        method: 'POST',
        body: JSON.stringify({
          versionNum: targetNum,
          actualSpend: Number($('actualSpend').value),
          actualViews: Number($('actualViews').value),
          actualPosts: Number($('actualPosts').value),
          reportedDate: $('reportedDate').value,
          notes: $('resultNotes').value,
        }),
      });
      syncStateFromCampaign(camp, targetNum);
      message('Actual results saved', `Recorded against v${targetNum}. Comparison updated below.`, 'ok', '', 'resultsFeedback');
      renderResultsView();
    } catch (err) {
      message('Failed to save results', err.message, 'error', '', 'resultsFeedback');
    }
  };

  // Workspace & Campaign Selectors
  $('workspaceSelect').onchange = e => selectWorkspace(e.target.value);
  $('campaignSelect').onchange = async e => {
    const cid = e.target.value;
    if (!cid) {
      activeCampaign = null; state = null; current = null; pendingAlternative = null; viewingVersionNum = null;
      try { localStorage.removeItem(campStorageKey); } catch {}
      render(); return;
    }
    const camp = await api(`/api/campaigns/${cid}`);
    pendingAlternative = null;
    syncStateFromCampaign(camp);
    render();
  };

  $('newClientBtn').onclick = () => { $('newClientError').hidden = true; $('newClientDialog').showModal(); };
  $('closeClientDialog').onclick = () => $('newClientDialog').close();
  $('newClientForm').onsubmit = async e => {
    e.preventDefault();
    try {
      const ws = await api('/api/workspaces', {
        method: 'POST',
        body: JSON.stringify({
          name: $('newClientName').value.trim(),
          industry: $('newClientIndustry').value.trim(),
          seedArchive: $('newClientSeed').checked,
        }),
      });
      workspaces.push(ws);
      $('newClientName').value = '';
      $('newClientIndustry').value = '';
      $('newClientDialog').close();
      await selectWorkspace(ws.id);
      message('Workspace created', `Switched to isolated client workspace “${ws.name}”.`, 'ok');
    } catch (err) {
      message('Cannot create client', err.message, 'error', '', 'newClientError');
    }
  };

  $('download').onclick = () => {
    const feeSum = current.picks.reduce((s, c) => s + c.price, 0);
    const payload = {
      approved: Boolean(state.approved),
      versionNum: viewingVersionNum,
      client: activeWorkspace?.name || 'Offline',
      brief: state.goal,
      audienceNote: state.audience || null,
      topic: state.topic,
      budgetINR: state.budget,
      committedINR: feeSum,
      remainingINR: state.budget - feeSum,
      forecastDayTwoViewsSumOfMedians: current.views,
      viewsCaveat: 'Sum of per-post median predictions conditional on trending; not verified unique audience reach or sales.',
      planningDate: baseModel.asOf,
      languageEngine: state.engine,
      blockedCreators: state.blocked,
      pinnedCreators: state.pinned,
      notices: state.notices || [],
      creators: current.picks,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const u = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = u;
    a.download = `approved-campaign${viewingVersionNum ? '-v' + viewingVersionNum : ''}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(u), 1000);
  };

  $('new').onclick = () => {
    if (serverOnline) {
      activeCampaign = null; state = null; current = null; pendingAlternative = null; viewingVersionNum = null;
      try { localStorage.removeItem(campStorageKey); } catch {}
      render();
    } else {
      clearLocal();
      location.reload();
    }
  };

  $('methodBtn').onclick = () => { renderMethodModal(); $('method').showModal(); };
  $('close').onclick = () => $('method').close();

  // ===== INITIALIZATION =====
  async function init() {
    legend();
    $('brief').value = example;
    renderMethodModal();

    const params = new URLSearchParams(location.search);
    if (params.get('fresh') === '1') {
      clearLocal();
      try { localStorage.removeItem(campStorageKey); } catch {}
    }

    // Probe optional Agency Server (falls back cleanly to Offline mode on file:// or static hosting)
    if (location.protocol.startsWith('http')) {
      try {
        const res = await fetch('/api/health', { cache: 'no-store' });
        if (res.ok) {
          const h = await res.json();
          if (h.serverPersistence) {
            serverOnline = true;
            aiConfigured = Boolean(h.aiAgent?.configured);
            aiProviderLabel = h.aiAgent?.provider || 'AI';
          }
        }
      } catch {}
    }

    if (serverOnline) {
      try {
        const data = await api('/api/workspaces');
        workspaces = data.workspaces || [];
        const savedTok = (() => { try { return localStorage.getItem(wsStorageKey); } catch { return null; } })();
        const matchWs = workspaces.find(w => w.workspaceToken === savedTok) || workspaces[0];
        if (matchWs) {
          if (params.get('fresh') === '1') {
            activeWorkspace = matchWs;
            try { localStorage.setItem(wsStorageKey, matchWs.workspaceToken); } catch {}
            const cData = await api('/api/creators');
            setPool(cData.creators);
            await refreshCampaignList();
            render();
          } else {
            await selectWorkspace(matchWs.id);
          }
          return;
        }
      } catch (err) {
        console.warn('Workspace bootstrap failed, falling back to offline:', err);
        serverOnline = false;
      }
    }

    // Offline fallback mode (localStorage persistence)
    renderWorkspaceBar();
    if (params.get('fresh') !== '1') {
      try {
        const savedRaw = localStorage.getItem(storageKey) || localStorage.getItem(legacyStorageKey);
        const saved = savedRaw ? JSON.parse(savedRaw) : null;
        if (saved && Number.isSafeInteger(saved.budget) && saved.budget >= 0 && Array.isArray(saved.pinned) && Array.isArray(saved.blocked) && evaluate(saved)) {
          state = { ...saved, notices: Array.isArray(saved.notices) ? saved.notices : [], history: Array.isArray(saved.history) ? saved.history : [] };
          render();
        }
      } catch {}
    }
  }

  init();
})();
