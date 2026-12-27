/* Optional server-side third-party AI agent proxy.
 *
 * Security & Governance:
 * - API keys are read strictly from server environment variables (OPENAI_API_KEY or GEMINI_API_KEY).
 * - Never sent to the browser, never committed, never logged.
 * - Sends ONLY the minimal campaign fields needed to interpret the request.
 * - The agent proposes structured changes ONLY. Spend It Right validates constraints,
 *   computes all budgets/forecasts with its own trained model snapshot & knapsack,
 *   keeps "what if" previews read-only, and requires explicit approval.
 * - Falls back cleanly when unavailable or unconfigured so drafts are always preserved.
 */

export function getAgentConfig() {
  if (process.env.OPENAI_API_KEY) {
    return {
      configured: true,
      provider: 'openai',
      model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
      inputCostPer1M: 0.15,
      outputCostPer1M: 0.60,
    };
  }
  if (process.env.GEMINI_API_KEY) {
    return {
      configured: true,
      provider: 'gemini',
      model: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
      inputCostPer1M: 0.30,
      outputCostPer1M: 2.50,
    };
  }
  return {
    configured: false,
    provider: 'none',
    model: 'none',
    inputCostPer1M: 0,
    outputCostPer1M: 0,
  };
}

function buildMinimalPrompt(message, ctx) {
  const minimal = {
    hasPlan: Boolean(ctx.hasPlan),
    budgetINR: ctx.budget ?? null,
    topic: ctx.topic ?? null,
    picks: Array.isArray(ctx.picks) ? ctx.picks : [],
    blocked: Array.isArray(ctx.blocked) ? ctx.blocked : [],
    pinned: Array.isArray(ctx.pinned) ? ctx.pinned : [],
    approved: Boolean(ctx.approved),
    availableTopics: Array.isArray(ctx.availableTopics) ? ctx.availableTopics : [],
    availableCreators: Array.isArray(ctx.availableCreators) ? ctx.availableCreators : [],
  };
  return [
    'You propose structured campaign plan edits for Spend It Right. Return ONLY valid JSON.',
    'Do NOT compute fees, totals, forecasts, or remaining budgets.',
    'Schema:',
    '{"kind":"new_brief|edit|hypothetical|question|approve|clarify","topic":"<from availableTopics or null>","questionType":"how_to_approve|why_creator|risks|methodology|summary|creator_list|stay_draft|general_info|null","questionCreators":["C0000"],"operations":[{"type":"exclude_creator|include_creator|unexclude_creator|unpin_creator","id":"C0000"},{"type":"set_budget","amount":600000},{"type":"adjust_budget_pct","pct":-20},{"type":"adjust_budget_delta","delta":-200000},{"type":"scale_budget","factor":0.5},{"type":"set_topic","topic":"Beauty & style"}],"clarificationQuestion":null,"summary":"one-sentence summary"}',
    'Safety rules:',
    '1. If message asks "what if" or "show me an alternative" or "preview", kind MUST be "hypothetical".',
    '2. Negated or questioned approval ("don\'t approve", "how do I approve?") MUST NOT be "approve".',
    '3. "Do not include C0799" / "avoid C0799" means exclude_creator C0799.',
    '4. "keep C1259" means include_creator C1259.',
    '5. Never confuse ages (18-24), dates, percentages, or post counts with rupees.',
    '6. Output creator IDs ONLY from availableCreators.',
    'State: ' + JSON.stringify(minimal),
    'Message: ' + JSON.stringify(message),
  ].join('\n');
}

export async function callThirdPartyAgent(message, minimalContext, timeoutMs = 8000) {
  const cfg = getAgentConfig();
  if (!cfg.configured) {
    return {
      ok: false,
      provider: 'none',
      model: 'none',
      latencyMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      estCostUsd: 0,
      reason: 'No server-side AI API key configured (set OPENAI_API_KEY or GEMINI_API_KEY)',
    };
  }

  const prompt = buildMinimalPrompt(message, minimalContext);
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  try {
    let rawText = '';
    let inTok = 0;
    let outTok = 0;

    if (cfg.provider === 'openai') {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`,
        },
        body: JSON.stringify({
          model: cfg.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [{ role: 'user', content: prompt }],
        }),
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}`);
      const data = await res.json();
      rawText = data.choices?.[0]?.message?.content || '';
      inTok = data.usage?.prompt_tokens || 0;
      outTok = data.usage?.completion_tokens || 0;
    } else if (cfg.provider === 'gemini') {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0, responseMimeType: 'application/json' },
        }),
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
      const data = await res.json();
      rawText = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
      inTok = data.usageMetadata?.promptTokenCount || 0;
      outTok = data.usageMetadata?.candidatesTokenCount || 0;
    }

    const cleaned = String(rawText).trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
    const proposed = JSON.parse(cleaned);
    const latencyMs = Date.now() - started;
    const estCostUsd = (inTok / 1e6) * cfg.inputCostPer1M + (outTok / 1e6) * cfg.outputCostPer1M;

    return {
      ok: true,
      provider: cfg.provider,
      model: cfg.model,
      latencyMs,
      inputTokens: inTok,
      outputTokens: outTok,
      estCostUsd: Number(estCostUsd.toFixed(6)),
      proposed,
    };
  } catch (err) {
    return {
      ok: false,
      provider: cfg.provider,
      model: cfg.model,
      latencyMs: Date.now() - started,
      inputTokens: 0,
      outputTokens: 0,
      estCostUsd: 0,
      reason: err?.message || 'AI API request failed',
    };
  } finally {
    clearTimeout(timer);
  }
}
