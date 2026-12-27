/* Exact 0/1 knapsack on the integer fee grid. Budget includes any pinned buys. */
(function () {
  const trust = { steady: 1, volatile: 0.8, thin: 0.7 };
  const nearby = [
    ['beautystyle', 'howto', 'lifestyle'],
    ['technology', 'education', 'scienceandtechnology', 'gaming'],
    ['food', 'howto', 'lifestyle'],
    ['fitness', 'sport', 'sports', 'lifestyle'],
    ['sport', 'sports', 'fitness'],
    ['travel', 'lifestyle', 'entertainment'],
    ['automotive', 'technology', 'lifestyle'],
    ['music', 'entertainment', 'film'],
    ['comedy', 'entertainment', 'film'],
    ['news', 'community', 'education'],
  ];

  function norm(s) {
    return String(s || '').toLowerCase().replace(/[^a-z]/g, '');
  }

  function affinity(c, topic) {
    if (!topic) return 1;
    const target = norm(topic), candidate = norm(c.topic);
    if (target === candidate || target.startsWith(candidate) || candidate.startsWith(target)) return 1;
    return nearby.some(g => g.includes(target) && g.includes(candidate)) ? 0.35 : 0.08;
  }

  function momentumFactor(c) {
    return 1 + 0.20 * Math.max(-0.5, Math.min(0.5, c.trend));
  }

  function riskFactor(c) {
    return trust[c.risk] ?? 0.7;
  }

  function value(c, topic) {
    return c.median * momentumFactor(c) * riskFactor(c) * affinity(c, topic);
  }

  function explainCreator(c, topic, isPinned = false) {
    const aff = affinity(c, topic);
    const mom = momentumFactor(c);
    const rsk = riskFactor(c);
    const score = value(c, topic);
    const fitLabel = !topic ? 'Open brief (1.00×)' : aff === 1 ? 'Direct topic fit (1.00×)' : aff >= 0.35 ? 'Adjacent topic (0.35×)' : 'Cross-topic override (0.08×)';
    const riskLabel = c.risk === 'thin' ? 'Thin history (0.70×)' : c.risk === 'volatile' ? 'Variable views (0.80×)' : 'Steady history (1.00×)';
    const trendPct = Math.round(c.trend * 100);
    const trendLabel = `${trendPct >= 0 ? '+' : ''}${trendPct}% momentum (${mom.toFixed(2)}×)`;
    return {
      affinity: aff,
      fitLabel,
      momentum: mom,
      trendPct,
      trendLabel,
      riskMultiplier: rsk,
      riskLabel,
      score: Math.round(score),
      isPinned,
      roiPerLakh: c.price > 0 ? Math.round((score / c.price) * 100000) : 0,
      medianViewsPerLakh: c.price > 0 ? Math.round((c.median / c.price) * 100000) : 0,
      note: isPinned
        ? 'Required by manager override; reserved before optimizing remaining budget.'
        : !topic
          ? `Open-brief candidate; ${riskLabel.toLowerCase()}, ${trendLabel.toLowerCase()}.`
          : aff === 1
            ? `Matches ${topic} directly; adjusted by ${riskLabel.toLowerCase()} and ${trendLabel.toLowerCase()}.`
            : `Adjacent to ${topic}; kept because direct pool is narrow or lower value.`,
    };
  }

  function solve(pool, budget, topic, blocked = [], pinned = []) {
    if (!Number.isSafeInteger(budget) || budget < 0) return null;
    const blockedSet = new Set(blocked);
    const pinnedSet = new Set(pinned);
    const forced = pool.filter(c => pinnedSet.has(c.id) && !blockedSet.has(c.id));
    const base = forced.reduce((s, c) => s + c.price, 0);
    if (base > budget) return null;
    const candidates = pool.filter(c => !blockedSet.has(c.id) && !pinnedSet.has(c.id) && c.price <= budget - base);
    // A specific brief only buys direct or adjacent categories. If the archive
    // has no credible match we leave the money uncommitted.
    const eligible = candidates.filter(c => !topic || affinity(c, topic) >= 0.35);
    const gcd = (a, b) => (b ? gcd(b, a % b) : a);
    const unit = eligible.reduce((n, c) => gcd(n, c.price), 0) || 1;
    const capacity = Math.min(Math.floor((budget - base) / unit), eligible.reduce((s, c) => s + Math.floor(c.price / unit), 0));
    const dp = new Float64Array(capacity + 1);
    const trace = new Array(eligible.length);
    for (let i = 0; i < eligible.length; i++) {
      const c = eligible[i];
      const selected = new Uint8Array(capacity + 1);
      const fee = Math.floor(c.price / unit);
      const v = value(c, topic);
      for (let b = capacity; b >= fee; b--) {
        const next = dp[b - fee] + v;
        if (next > dp[b] + 1e-8) {
          dp[b] = next;
          selected[b] = 1;
        }
      }
      trace[i] = selected;
    }
    let where = capacity;
    while (where > 0 && Math.abs(dp[where] - dp[where - 1]) < 1e-8) where--;
    const picks = [...forced];
    for (let i = eligible.length - 1; i >= 0; i--) {
      if (trace[i][where]) {
        picks.push(eligible[i]);
        where -= Math.floor(eligible[i].price / unit);
      }
    }
    picks.sort((a, b) => value(b, topic) - value(a, topic) || a.id.localeCompare(b.id));
    const spend = picks.reduce((s, c) => s + c.price, 0);
    const views = picks.reduce((s, c) => s + c.median, 0);
    const lowSum = picks.reduce((s, c) => s + c.low, 0);
    const highSum = picks.reduce((s, c) => s + c.high, 0);
    const utility = picks.reduce((s, c) => s + value(c, topic), 0);
    return {
      picks,
      spend,
      remaining: budget - spend,
      views,
      lowSum,
      highSum,
      utility,
      eligibleCount: eligible.length + forced.length,
    };
  }

  function diff(before, after) {
    if (!before || !after) return null;
    const bIds = new Set(before.picks.map(c => c.id));
    const aIds = new Set(after.picks.map(c => c.id));
    return {
      added: after.picks.filter(c => !bIds.has(c.id)),
      removed: before.picks.filter(c => !aIds.has(c.id)),
      kept: after.picks.filter(c => bIds.has(c.id)),
      spendDelta: after.spend - before.spend,
      viewsDelta: after.views - before.views,
      utilityDelta: Math.round(after.utility - before.utility),
    };
  }

  globalThis.SpendPlanner = {
    solve,
    affinity,
    value,
    momentumFactor,
    riskFactor,
    explainCreator,
    diff,
    trust,
  };
})();
