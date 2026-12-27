/* General, context-aware campaign request interpreter.
 *
 * Design:
 * - Code extracts and separates typed entities (creator IDs, age ranges, dates,
 *   post/creator counts, percentages, and INR currency amounts in Indian/global formats).
 * - Multi-clause parsing handles compound requests, negation, instruction reordering,
 *   questions, hypotheticals ("what if"), conflicts, and typos.
 * - When Chrome's on-device generative model (globalThis.LanguageModel) is available
 *   (or an injected modelClient is provided in tests), it interprets language intent
 *   into a strict JSON patch. Every field, creator ID, amount, and negation safety rule
 *   is validated in code before anything reaches the planner.
 * - Prices, totals, forecasts, ranges, and remaining budget always come from code/data.
 */
(function () {
  'use strict';

  const WORD_NUMS = {
    zero: 0, nil: 0, no: 0, none: 0,
    a: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
    eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
    twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  };

  // Canonical typo corrections applied conservatively on lowercase tokens.
  const TYPO_MAP = {
    exlcude: 'exclude', exclde: 'exclude', exculde: 'exclude', exlude: 'exclude', exclud: 'exclude',
    inlcude: 'include', inclde: 'include', inculde: 'include', includ: 'include',
    aprove: 'approve', appove: 'approve', approv: 'approve', approove: 'approve', apprve: 'approve',
    budgt: 'budget', buget: 'budget', budjet: 'budget', bduget: 'budget', bugets: 'budget',
    suncreen: 'sunscreen', suncscreen: 'sunscreen', sunscren: 'sunscreen', sunsceen: 'sunscreen', sunscrenn: 'sunscreen',
    skincrae: 'skincare', sknicare: 'skincare',
    lahk: 'lakh', laks: 'lacs', lkah: 'lakh', lkh: 'lakh',
    corer: 'crore', croer: 'crore', cror: 'crore', croes: 'crores',
    thousnd: 'thousand', thosand: 'thousand', thouand: 'thousand',
    expalin: 'explain', explian: 'explain', explan: 'explain', exlpain: 'explain',
    recalulate: 'recalculate', recalcuate: 'recalculate', recalculat: 'recalculate',
    compar: 'compare', comapre: 'compare', comapare: 'compare',
    remvoe: 'remove', rmove: 'remove', remve: 'remove',
    incerase: 'increase', increse: 'increase', inrease: 'increase', inrcease: 'increase',
    decraese: 'decrease', decrese: 'decrease', dcrease: 'decrease',
    redcue: 'reduce', reduse: 'reduce', reuce: 'reduce', reduc: 'reduce',
    halfe: 'half', hlf: 'half',
    duble: 'double', doubel: 'double',
    percnt: 'percent', percet: 'percent', precent: 'percent', procent: 'percent', parcent: 'percent',
    availabe: 'available', avalable: 'available',
    campagn: 'campaign', campain: 'campaign', capmaign: 'campaign',
    creater: 'creator', creatr: 'creator', ceator: 'creator', creaor: 'creator',
    creaters: 'creators', creatrs: 'creators',
    bauty: 'beauty', beuty: 'beauty',
    educaton: 'education', eduaction: 'education',
    fitnes: 'fitness', fittness: 'fitness',
    fasion: 'fashion',
    technlogy: 'technology', tecnology: 'technology', technolgy: 'technology',
    smartphne: 'smartphone', smatphone: 'smartphone',
    headphnes: 'headphones', headfones: 'headphones',
    gamng: 'gaming',
    shampo: 'shampoo',
    moisturiser: 'moisturizer',
    launc: 'launch', luanch: 'launch', launhc: 'launch',
    chagne: 'change', chnage: 'change',
    wihtout: 'without', withot: 'without',
    excep: 'except',
    skiping: 'skipping',
    pinn: 'pin',
    unblck: 'unblock',
    finalise: 'finalize',
    dont: "don't",
    cant: "can't",
    wont: "won't",
    shouldnt: "shouldn't",
    didnt: "didn't",
    isnt: "isn't",
    havent: "haven't",
    doesnt: "doesn't",
    wouldnt: "wouldn't",
    couldnt: "couldn't",
  };

  // Domain keyword map -> { topic, closestIfMissing }
  // Ordered cleanly; multi-word phrases checked before single words.
  const TOPIC_LEXICON = [
    { topic: 'Beauty & style', terms: ['beauty & style', 'beauty and style', 'sunscreen', 'sunblock', 'spf', 'skincare', 'skin care', 'moisturizer', 'face wash', 'cleanser', 'serum', 'lipstick', 'lip balm', 'makeup', 'cosmetics', 'haircare', 'hair care', 'shampoo', 'conditioner', 'beauty', 'fashion', 'grooming', 'perfume', 'fragrance', 'deodorant', 'body lotion', 'lotion', 'acne', 'salon', 'cosmetic', 'eyewear', 'jewellery', 'jewelry', 'apparel', 'clothing', 'watches', 'sneakers', 'style'] },
    { topic: 'Technology', terms: ['technology', 'smartphone', 'smartwatch', 'headphones', 'earbuds', 'earphones', 'laptop', 'gadget', 'gadgets', 'electronics', 'tablet', 'camera', 'speaker', 'charger', 'powerbank', 'software', 'saas', 'fintech', 'upi', 'wallet', 'cybersecurity', 'ai app', 'mobile app', 'phone', 'tech', 'device', 'hardware', 'app'] },
    { topic: 'Gaming', terms: ['gaming', 'esports', 'console', 'playstation', 'xbox', 'pc game', 'mobile game', 'gamer', 'arcade', 'game', 'games', 'streamer', 'stream'] },
    { topic: 'Education', terms: ['education', 'online course', 'edtech', 'coaching', 'tutoring', 'tutor', 'bootcamp', 'certification', 'language learning', 'course', 'courses', 'exam', 'jee', 'neet', 'upsc', 'cat', 'ielts', 'upskill', 'study', 'learning', 'school', 'books', 'stationery', 'notebook', 'classes'] },
    { topic: 'Sport', terms: ['sport', 'sports', 'cricket', 'football', 'soccer', 'badminton', 'marathon', 'running', 'tennis', 'athletics', 'cycling', 'swimming', 'jersey', 'racket', 'stadium', 'tournament', 'match', 'shoes'] },
    { topic: 'Fitness', fallback: 'Sport', terms: ['fitness', 'workout', 'gym', 'yoga', 'protein', 'whey', 'supplement', 'supplements', 'weight loss', 'activewear', 'athleisure', 'pilates', 'runners', 'marathon runner'] },
    { topic: 'Food', fallback: 'How-to', terms: ['food', 'snack', 'snacks', 'beverage', 'drink', 'drinks', 'coffee', 'tea', 'juice', 'soda', 'energy drink', 'chocolate', 'chips', 'biscuit', 'biscuits', 'restaurant', 'cafe', 'recipe', 'recipes', 'cooking', 'kitchen', 'spice', 'masala', 'cereal', 'oats', 'ice cream', 'bakery', 'biryani', 'noodles', 'protein bar', 'granola', 'kombucha', 'meal', 'nutrition'] },
    { topic: 'Travel', fallback: 'Lifestyle', terms: ['travel', 'tourism', 'destination', 'hotel', 'flight', 'flights', 'vacation', 'holiday', 'trip', 'backpacking', 'luggage', 'suitcase', 'resort', 'airlines', 'tour'] },
    { topic: 'Automotive', fallback: 'Technology', terms: ['automotive', 'automobile', 'car', 'cars', 'bike', 'bikes', 'scooter', 'ev', 'electric vehicle', 'motorcycle', 'tyre', 'tyres', 'motor'] },
    { topic: 'Music', terms: ['music', 'song', 'album', 'single', 'concert', 'singer', 'band', 'guitar', 'piano', 'podcast', 'audio', 'dj', 'track', 'soundtrack', 'vinyl', 'music festival'] },
    { topic: 'Film', terms: ['film', 'movie', 'cinema', 'trailer', 'documentary', 'short film', 'theatre', 'theater', 'release'] },
    { topic: 'Comedy', terms: ['comedy', 'standup', 'stand-up', 'sketch', 'parody', 'humour', 'humor', 'meme', 'funny'] },
    { topic: 'Entertainment', terms: ['entertainment', 'web series', 'ott', 'bollywood', 'tv show', 'celebrity', 'series', 'show'] },
    { topic: 'How-to', terms: ['how-to', 'howto', 'diy', 'craft', 'crafts', 'tutorial', 'repair', 'home repair', 'kitchenware', 'appliance', 'blender', 'mixer', 'paint', 'tool', 'tools', 'handmade'] },
    { topic: 'Lifestyle', terms: ['lifestyle', 'home decor', 'decor', 'furniture', 'mattress', 'bedding', 'wellness', 'minimalism', 'backpack', 'bag', 'bags', 'gift', 'gifts', 'pet', 'dog', 'cat', 'baby', 'parenting', 'home'] },
    { topic: 'News', terms: ['news', 'journalism', 'magazine', 'newsletter', 'finance news', 'current affairs', 'investing', 'stock market'] },
    { topic: 'Community', terms: ['community', 'ngo', 'charity', 'nonprofit', 'volunteer', 'sustainability', 'eco-friendly', 'eco', 'environment', 'social impact'] },
  ];

  // Audience / demographic targeting descriptors that the 2018 trending dataset CANNOT verify.
  const DEMOGRAPHIC_PATTERNS = [
    { label: 'age group', re: /\b(?:ages?\s+\d{1,2}(?:\s*(?:-|to|and)\s*\d{1,2})?|\d{1,2}\s*(?:-|to)\s*\d{1,2}\s*(?:year[- ]?olds?|yrs?|y\/o|years?\s+of\s+age)|\d{1,2}\s*\+\s*(?:year[- ]?olds?|yrs?|age|demographic)?)\b/i },
    { label: 'college / student audience', re: /\b(college\s+students?|university\s+students?|students?|campus|freshers?)\b/i },
    { label: 'generational segment', re: /\b(gen[- ]?z|millennials?|boomers?|teens?|teenagers?|youth|kids?|children|toddlers?|seniors?|elderly|young\s+adults?|young\s+professionals?)\b/i },
    { label: 'gender / household segment', re: /\b(women|woman|female|females|men|man|male|males|moms?|mothers?|dads?|fathers?|parents?|homemakers?|brides?|grooms?)\b/i },
    { label: 'geography / language targeting', re: /\b(tier[- ]?[123]|mumbai|delhi|ncr|bengaluru|bangalore|hyderabad|chennai|kolkata|pune|ahmedabad|jaipur|south\s+india|north\s+india|hindi[- ]speaking|tamil[- ]speaking|telugu[- ]speaking|marathi[- ]speaking|regional|local\s+city|metro\s+cities)\b/i },
    { label: 'income / occupation segment', re: /\b(working\s+professionals?|hnwi|affluent|budget[- ]conscious|software\s+engineers?|doctors?|founders?|freelancers?|gamers?)\b/i },
  ];

  const BROAD_BRIEF_RE = /\b(all\s+topics?|any\s+topic|general|broad(?:\s+reach|\s+awareness)?|open\s+brief|brand\s+awareness|maximum\s+views|max\s+views|everything)\b/i;

  function normalizeText(input) {
    let s = String(input || '')
      .replace(/[\u2018\u2019\u2032`]/g, "'")
      .replace(/[\u201C\u201D]/g, '"')
      .replace(/[\u2010-\u2015\u2212]/g, '-')
      .replace(/\u00A0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    // Apply conservative word-level typo corrections while preserving creator IDs and digits.
    s = s.replace(/\b([A-Za-z']+)\b/g, (tok) => {
      const low = tok.toLowerCase();
      if (Object.hasOwn(TYPO_MAP, low)) return TYPO_MAP[low];
      return tok;
    });
    return s;
  }

  function unitMultiplier(unit) {
    const u = String(unit || '').toLowerCase();
    if (/^(cr|crore)/.test(u)) return 1e7;
    if (/^(l|lac|lakh)/.test(u)) return 1e5;
    if (/^(k|th|thousand)/.test(u)) return 1e3;
    if (/^(m|mn|million)/.test(u)) return 1e6;
    return 1;
  }

  function normalizeCreatorId(rawDigits) {
    const d = String(rawDigits).replace(/^0+/, '') || '0';
    return d.length <= 4 ? 'C' + d.padStart(4, '0') : 'C' + d;
  }

  function extractCreatorMentions(text, knownIds = null) {
    const found = [];
    const seen = new Set();
    const add = (id, start, end) => {
      found.push({ id, start, end });
      seen.add(id);
    };
    // Match standard archive C#### IDs (and c799 shorthand)
    const re = /\bC\s*[-#]?\s*(\d{1,5})\b/gi;
    let m;
    while ((m = re.exec(text)) !== null) {
      add(normalizeCreatorId(m[1]), m.index, m.index + m[0].length);
    }
    const re2 = /\b(?:creator|influencer)\s*#?\s*(0\d{2,4}|\d{3,5})\b/gi;
    while ((m = re2.exec(text)) !== null) {
      const id = normalizeCreatorId(m[1]);
      if (!seen.has(id)) add(id, m.index, m.index + m[0].length);
    }
    // Also match ANY custom imported agency creator ID present in the active workspace roster (e.g. AG101, BR-22)
    if (knownIds && knownIds.size) {
      for (const kid of knownIds) {
        if (seen.has(kid)) continue;
        const esc = String(kid).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const kre = new RegExp(`\\b${esc}\\b`, 'gi');
        while ((m = kre.exec(text)) !== null) {
          add(kid, m.index, m.index + m[0].length);
        }
      }
    }
    found.sort((a, b) => a.start - b.start);
    return found;
  }

  function blankSpan(chars, start, end) {
    for (let i = Math.max(0, start); i < Math.min(chars.length, end); i++) chars[i] = ' ';
  }

  function extractTypedEntities(text, knownIds = null) {
    const chars = [...text];
    const ageRanges = [];
    const audienceFlags = [];
    const percentages = [];
    const dates = [];
    const counts = [];
    const creators = extractCreatorMentions(text, knownIds);

    // Mask creator IDs so digits inside IDs are never parsed as money.
    for (const c of creators) blankSpan(chars, c.start, c.end);

    // 1. Age ranges & ages (mask ENTIRE match so "to 24" never triggers money parser)
    const agePatterns = [
      /\bages?\s+(?:between\s+)?(\d{1,2})\s*(?:-|to|and)\s*(\d{1,2})(?:\s*(?:year[- ]?olds?|yrs?|y\/o|years?))?\b/gi,
      /\b(?:between\s+)?(\d{1,2})\s*(?:-|to)\s*(\d{1,2})\s*(?:year[- ]?olds?|yrs?|y\/o|years?\s+of\s+age|age\s+group)\b/gi,
      /\baged?\s+(\d{1,2})\s*\+?(?:\s*(?:year[- ]?olds?|yrs?|y\/o))?\b/gi,
      /\b(\d{1,2})\s*\+\s*(?:year[- ]?olds?|yrs?|audience|demographic|age)?\b/gi,
      /\b(?:under|over|above|below)\s+(\d{1,2})\s*(?:year[- ]?olds?|yrs?|years?\s+old|age)?\b/gi,
    ];
    for (const re of agePatterns) {
      const cur = chars.join('');
      let m;
      while ((m = re.exec(cur)) !== null) {
        ageRanges.push({
          raw: text.slice(m.index, m.index + m[0].length).trim(),
          min: m[1] ? Number(m[1]) : null,
          max: m[2] ? Number(m[2]) : null,
        });
        blankSpan(chars, m.index, m.index + m[0].length);
      }
    }
    // Check standalone "18-24" when audience-adjacent ("to 18-24", "target 18-24", "for 18-24")
    {
      const cur = chars.join('');
      const reBareAge = /\b(?:for|to|target(?:ing)?)\s+(\d{1,2})\s*-\s*(\d{1,2})\b/gi;
      let m;
      while ((m = reBareAge.exec(cur)) !== null) {
        const a = Number(m[1]), b = Number(m[2]);
        if (a >= 10 && b <= 99 && a < b) {
          ageRanges.push({ raw: `${a}-${b}`, min: a, max: b });
          blankSpan(chars, m.index + m[0].indexOf(m[1]), m.index + m[0].length);
        }
      }
    }

    // 2. Percentages (extract value + direction cues before masking)
    {
      const cur = chars.join('');
      const rePct = /([+-]?\d+(?:\.\d+)?)\s*(?:%|(?:percent|per\s+cent|pct)\b)/gi;
      let m;
      while ((m = rePct.exec(cur)) !== null) {
        const start = m.index, end = m.index + m[0].length;
        percentages.push({ value: Number(m[1]), raw: m[0].trim(), start, end });
        blankSpan(chars, start, end);
      }
    }

    // 3. Dates & durations
    const datePatterns = [
      /\b\d{4}-\d{2}-\d{2}\b/g,
      /\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g,
      /\b\d{1,2}\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\s+\d{4})?\b/gi,
      /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\s+\d{1,2},?)?\s+\d{4}\b/gi,
      /\b(?:Q[1-4](?:\s*\d{2,4})?|FY\s?\d{2,4}|20\d{2})\b/gi,
      /\bday[- ]?(?:two|2|one|1|three|3|seven|7)\b/gi,
    ];
    for (const re of datePatterns) {
      const cur = chars.join('');
      let m;
      while ((m = re.exec(cur)) !== null) {
        dates.push(text.slice(m.index, m.index + m[0].length).trim());
        blankSpan(chars, m.index, m.index + m[0].length);
      }
    }

    // 4. Post / creator / time-unit counts (mask so "3 posts" or "2 weeks" is never money)
    {
      const cur = chars.join('');
      const reCount = /\b(\d+(?:\.\d+)?)\s*[- ]?(?:posts?|videos?|creators?|influencers?|picks?|slots?|bookings?|uploads?|reels?|shorts?|campaigns?|days?|weeks?|months?|years?|hours?|hrs?|mins?|minutes?|people|views?|likes?|followers?|subscribers?)\b/gi;
      let m;
      while ((m = reCount.exec(cur)) !== null) {
        counts.push({ value: Number(m[1]), raw: text.slice(m.index, m.index + m[0].length).trim(), start: m.index, end: m.index + m[0].length });
        blankSpan(chars, m.index, m.index + m[0].length);
      }
    }

    // 5. Audience / demographic targeting flags (for honest limitation notices)
    for (const dp of DEMOGRAPHIC_PATTERNS) {
      const m = text.match(dp.re);
      if (m) audienceFlags.push({ label: dp.label, matched: m[0] });
    }
    if (ageRanges.length && !audienceFlags.some(f => f.label === 'age group')) {
      audienceFlags.unshift({ label: 'age group', matched: ageRanges[0].raw });
    }

    return {
      maskedText: chars.join(''),
      creators,
      ageRanges,
      audienceFlags,
      percentages,
      dates,
      counts,
    };
  }

  // Extract all INR monetary expressions with their exact value, preposition, and span.
  function extractMoneyTokens(maskedText) {
    const tokens = [];
    const occupied = [];
    const overlaps = (s, e) => occupied.some(([a, b]) => s < b && e > a);
    const push = (amount, prep, start, end, raw, explicitCurrency = false) => {
      if (overlaps(start, end)) return;
      occupied.push([start, end]);
      tokens.push({ amount, prep: (prep || '').toLowerCase().trim(), start, end, raw: raw.trim(), explicitCurrency });
    };

    // Word-form amounts: "half a lakh", "ten lakh", "one crore", "five lacs", "zero budget"
    const wordRe = /\b(from|to|by|of|at|under|max|cap|with|around|for|is|spend|budget|limit|set|make)?\s*(half\s+a|a|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|zero|nil|no)\s+(crores?|cr|lakhs?|lacs?|lac|thousand|million|rupees|inr|budget)\b/gi;
    let m;
    while ((m = wordRe.exec(maskedText)) !== null) {
      const word = m[2].toLowerCase().replace(/\s+/g, ' ');
      const unit = m[3].toLowerCase();
      if (unit === 'budget' && (word === 'zero' || word === 'nil' || word === 'no')) {
        push(0, m[1] || 'set', m.index, m.index + m[0].length, m[0], true);
        continue;
      }
      if (unit === 'budget') continue;
      const base = word === 'half a' ? 0.5 : WORD_NUMS[word];
      if (base === undefined) continue;
      const val = Math.round(base * unitMultiplier(unit));
      push(val, m[1], m.index, m.index + m[0].length, m[0], true);
    }

    // Numeric amounts with currency prefix OR unit suffix (supports negative sign for validation!)
    // Pattern A: ₹ / Rs / INR followed by number and optional unit
    const patA = /(?:(from|to|by|of|at|under|max|below|cap(?:\s+at)?|limit(?:\s+to)?|with|around|about|~)\s+)?(-?)\s*(?:₹|rs\.?|inr)\s*(-?\d[\d,]*(?:\.\d+)?)\s*(crores?|cr\b|lakhs?|lacs?|lac\b|l\b|k\b|thousand|million|mn\b|m\b)?/gi;
    while ((m = patA.exec(maskedText)) !== null) {
      const sign = (m[2] === '-' || m[3].startsWith('-')) ? -1 : 1;
      const num = Math.abs(Number(m[3].replace(/,/g, '')));
      if (!Number.isFinite(num)) continue;
      const val = Math.round(sign * num * unitMultiplier(m[4]));
      push(val, m[1], m.index, m.index + m[0].length, m[0], true);
    }

    // Pattern B: Number with explicit Indian/global money unit (no prefix required): 6L, 6 lakh, 600k, 1.5cr, 50000 rupees
    const patB = /(?:(from|to|by|of|at|under|max|below|cap(?:\s+at)?|limit(?:\s+to)?|with|around|about|~)\s+)?(-?\d[\d,]*(?:\.\d+)?)\s*(crores?|cr\b|lakhs?|lacs?|lac\b|l\b|k\b|thousand|million|mn\b|rupees|inr\b)\b/gi;
    while ((m = patB.exec(maskedText)) !== null) {
      const num = Number(m[2].replace(/,/g, ''));
      if (!Number.isFinite(num)) continue;
      const val = Math.round(num * unitMultiplier(m[3]));
      push(val, m[1], m.index, m.index + m[0].length, m[0], true);
    }

    // Pattern C: Formatted Indian/Western integer with commas (e.g. 6,00,000 or 1,000,000 or 50,000)
    const patC = /(?:(from|to|by|of|at|under|max|below|cap(?:\s+at)?|limit(?:\s+to)?|with|around|about|~)\s+)?(-?\d{1,3}(?:,\d{2,3})+)(?!\d)/gi;
    while ((m = patC.exec(maskedText)) !== null) {
      const val = Math.round(Number(m[2].replace(/,/g, '')));
      if (!Number.isFinite(val)) continue;
      push(val, m[1], m.index, m.index + m[0].length, m[0], true);
    }

    // Pattern D: Bare integer (e.g. "budget 600000", "set to 500000", "budget to 0", "budget of 0")
    const patD = /\b(budget(?:\s+(?:is|of|to|at))?|spend(?:\s+(?:limit|cap|to|of))?|limit(?:\s+to)?|cap(?:\s+at)?|set(?:\s+it)?\s+to|make(?:\s+it)?|reduce\s+(?:it\s+)?to|cut\s+(?:it\s+)?to|raise\s+(?:it\s+)?to|increase\s+(?:it\s+)?to|from|to|by)\s+(-?\d{1,10})\b(?!\s*%)/gi;
    while ((m = patD.exec(maskedText)) !== null) {
      const rawNum = Number(m[2]);
      if (!Number.isFinite(rawNum)) continue;
      const prep = m[1].toLowerCase();
      // Guard tiny bare numbers unless clearly budget-explicit or zero
      const explicitCue = /budget|spend|limit|cap/.test(prep) || rawNum === 0 || Math.abs(rawNum) >= 1000;
      if (!explicitCue) continue;
      const simplePrep = /\bby\b/.test(prep) ? 'by' : /\bfrom\b/.test(prep) ? 'from' : /\bto\b/.test(prep) ? 'to' : /\bof\b/.test(prep) ? 'of' : prep;
      push(Math.round(rawNum), simplePrep, m.index, m.index + m[0].length, m[0], false);
    }

    tokens.sort((a, b) => a.start - b.start);
    return tokens;
  }

  // Public helper for direct INR amount extraction from a text snippet.
  // Returns the target amount (for "from ₹10 lakh to ₹6 lakh" returns 600000!).
  // Never returns age ranges, dates, percentages, or post counts.
  function amount(s) {
    const norm = normalizeText(s);
    const entities = extractTypedEntities(norm);
    const tokens = extractMoneyTokens(entities.maskedText);
    if (!tokens.length) return null;
    // Prefer "to X" if present (handles "from ₹10 lakh to ₹6 lakh" AND "to ₹6 lakh from ₹10 lakh")
    const toTok = tokens.filter(t => /^to$/.test(t.prep));
    if (toTok.length) return toTok[toTok.length - 1].amount;
    // Otherwise prefer non-"from" token
    const nonFrom = tokens.filter(t => t.prep !== 'from');
    if (nonFrom.length) return nonFrom[nonFrom.length - 1].amount;
    return tokens[tokens.length - 1].amount;
  }

  function detectTopic(text, availableTopics = []) {
    const low = text.toLowerCase();
    // 1. Check explicit topic names in availableTopics first
    for (const t of availableTopics) {
      if (low.includes(t.toLowerCase())) {
        return { topic: t, matchedTerm: t, exact: true, note: null, requestedTopic: t };
      }
    }
    // 2. Check domain lexicon (longest phrase first so "online course" beats "course", "face wash" beats "wash")
    const hits = [];
    for (const entry of TOPIC_LEXICON) {
      for (const term of entry.terms) {
        const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`\\b${escaped}\\b`, 'i');
        if (re.test(low)) {
          hits.push({ entry, term, score: term.length + (entry.fallback ? 0 : 2) });
          break;
        }
      }
    }
    if (hits.length) {
      hits.sort((a, b) => b.score - a.score);
      const best = hits[0];
      const exactSupported = !availableTopics.length || availableTopics.includes(best.entry.topic);
      if (exactSupported) {
        return { topic: best.entry.topic, matchedTerm: best.term, exact: true, note: null, requestedTopic: best.entry.topic };
      }
      const fallback = best.entry.fallback && (!availableTopics.length || availableTopics.includes(best.entry.fallback))
        ? best.entry.fallback
        : (availableTopics.includes('Lifestyle') ? 'Lifestyle' : availableTopics[0] || null);
      return {
        topic: fallback,
        matchedTerm: best.term,
        exact: false,
        requestedTopic: best.entry.topic,
        note: `The June 2018 snapshot has no active "${best.entry.topic}" creators for "${best.term}". Using closest available category: "${fallback}" (with adjacent topics allowed).`,
      };
    }
    if (BROAD_BRIEF_RE.test(low)) {
      return { topic: null, matchedTerm: 'open brief', exact: true, note: 'Open brief: optimizing across all available creator categories.', requestedTopic: null };
    }
    return { topic: null, matchedTerm: null, exact: false, note: null, requestedTopic: null };
  }

  function isHypotheticalText(text) {
    return /\b(what\s+if|suppose|if\s+we|if\s+i|how\s+would|would\s+it\s+(?:change|be|help|hurt|save|cost)|could\s+we\s+compare|what\s+happens\s+if|what\s+would\s+happen|alternative\s+scenario|show\s+(?:me\s+)?an?\s+alternative|suggest\s+an?\s+alternative|give\s+(?:me\s+)?an?\s+alternative|build\s+an?\s+alternative|compare\s+an?\s+alternative|compare\s+with|compare\s+against|as\s+an\s+alternative|just\s+checking|preview|simulate|hypothetically|instead\s+what\s+if|lower[- ]budget\s+option|alternative\s+option)\b/i.test(text);
  }

  function isQuestionText(text) {
    const t = text.trim();
    if (t.endsWith('?')) return true;
    return /^(can|could|would|should|how|what|why|when|where|who|which|is|are|do|does|did|will|explain|tell me|walk me through)\b/i.test(t)
      && !/\b(do not|don't|never)\s+(include|pin|add|book|use|back|pick|approve|confirm|finalize)\b/i.test(t)
      && !/\b(?:please\s+)?(?:cut|reduce|set|change|exclude|remove|drop|include|pin|approve)\b/i.test(t.replace(/^can you\s+(?:explain|tell)/i, 'explain'));
  }

  // Split compound messages into action clauses without breaking "from X to Y" or "C1, C2".
  function splitClauses(text) {
    let s = text
      .replace(/\bRs\.\s*/gi, 'Rs ')
      .replace(/;\s*/g, ' || ')
      .replace(/\n+/g, ' || ')
      .replace(/\.\s+(?=[A-Za-z])/g, ' || ');
    // Split on ", " or " and " / " also " / " then " / " plus " / " but " when starting a new directive
    const cue = '(?:cut|reduce|lower|decrease|trim|slash|drop|shrink|bring\\s+down|raise|increase|bump|boost|add|set|make|cap|limit|change|adjust|update|double|halve|exclude|remove|block|ban|avoid|skip|leave\\s+out|omit|without|except|reject|include|pin|require|reserve|book|back|keep|retain|unblock|unexclude|unpin|allow|bring\\s+back|also|then|do\\s+not|don\'t|never|cannot|can\'t|approve|sign\\s+off|finalize|confirm|explain|why|what|how|compare|tell)';
    s = s.replace(new RegExp(`\\s*,\\s+(?=${cue}\\b)`, 'gi'), ' || ');
    s = s.replace(new RegExp(`\\s+(?:and|but|also|then|plus|while)\\s+(?=${cue}\\b)`, 'gi'), ' || ');
    // Handle "and also" / "and then" leftovers
    s = s.replace(/\|\|\s*(?:also|then|and)\s+/gi, '|| ');
    return s.split('||').map(c => c.trim()).filter(Boolean);
  }

  function parseClauseBudget(clause, knownIds = null) {
    const low = clause.toLowerCase();
    const entities = extractTypedEntities(clause, knownIds);
    const tokens = extractMoneyTokens(entities.maskedText);
    const pcts = entities.percentages;
    const ops = [];
    const issues = [];

    const hasBudgetWord = /\b(budget|spend|spending|limit|cap|allocate|funds?|money|amount|cost|price)\b/i.test(low);
    const hasCutVerb = /\b(cut|reduce|lower|decrease|trim|slash|drop|shrink|subtract|deduct|less|down|shrink|tighten)\b/i.test(low);
    const hasRaiseVerb = /\b(increase|raise|bump|boost|add|expand|grow|more|up|extra|additional|top\s+up)\b/i.test(low);
    const hasSetVerb = /\b(set|make|change|update|adjust|cap|limit|allocate|have|got|only\s+have|with|is|at|reset)\b/i.test(low);

    // Relative scaling phrases
    if (/\b(in\s+half|halve|half\s+(?:the|my|this|our)\s+budget|cut\s+(?:the\s+|my\s+)?(?:budget\s+)?(?:in\s+)?half|half\s+budget)\b/i.test(low)) {
      ops.push({ type: 'scale_budget', factor: 0.5, source: 'cut in half' });
      return { ops, issues };
    }
    if (/\b(double|twice|2x|two\s+times)\b/i.test(low) && (hasBudgetWord || !/\b(posts?|creators?|views?)\b/i.test(low))) {
      ops.push({ type: 'scale_budget', factor: 2, source: 'double budget' });
      return { ops, issues };
    }
    if (/\b(triple|3x|three\s+times)\b/i.test(low) && hasBudgetWord) {
      ops.push({ type: 'scale_budget', factor: 3, source: 'triple budget' });
      return { ops, issues };
    }
    if (/\ba\s+quarter\b/i.test(low) && (hasCutVerb || hasRaiseVerb || hasSetVerb)) {
      if (hasCutVerb && !/\bto\s+a\s+quarter\b/i.test(low)) ops.push({ type: 'adjust_budget_pct', pct: -25, source: 'cut by a quarter (25%)' });
      else if (hasRaiseVerb) ops.push({ type: 'adjust_budget_pct', pct: 25, source: 'increase by a quarter (25%)' });
      else ops.push({ type: 'scale_budget', factor: 0.25, source: 'quarter budget' });
      return { ops, issues };
    }

    // Percentage changes ("cut by 20%", "reduce 15%", "increase by 10%", "20% less", "20% more")
    if (pcts.length && (hasBudgetWord || hasCutVerb || hasRaiseVerb || /\b(less|more|off)\b/i.test(low))) {
      const p = pcts[0].value;
      if (p < 0 || (!hasCutVerb && !hasRaiseVerb && !/\b(less|more|off)\b/i.test(low))) {
        issues.push({ code: 'ambiguous_pct', message: `Should I increase or decrease the budget by ${Math.abs(p)}%?` });
      } else if (hasCutVerb || /\b(less|off)\b/i.test(low)) {
        if (p > 100) {
          issues.push({ code: 'invalid_pct', message: `Cutting the budget by ${p}% would make it negative. Specify 0%–100% or a rupee target.` });
        } else {
          ops.push({ type: 'adjust_budget_pct', pct: -Math.abs(p), source: `cut by ${Math.abs(p)}%` });
        }
      } else {
        ops.push({ type: 'adjust_budget_pct', pct: Math.abs(p), source: `increase by ${Math.abs(p)}%` });
      }
      return { ops, issues };
    }

    if (!tokens.length) return { ops, issues };

    // "from X to Y" (either order: "from X to Y" OR "to Y from X")
    const fromTok = tokens.find(t => t.prep === 'from');
    const toTok = tokens.filter(t => t.prep === 'to');
    if (toTok.length) {
      const target = toTok[toTok.length - 1];
      if (target.amount < 0) {
        issues.push({ code: 'negative_budget', message: `Budget cannot be negative (${target.raw}). Enter ₹0 or a positive rupee amount.` });
      } else {
        ops.push({ type: 'set_budget', amount: target.amount, fromAmount: fromTok ? fromTok.amount : null, source: target.raw });
      }
      return { ops, issues };
    }

    // Explicit "by X" relative change
    const byTok = tokens.find(t => t.prep === 'by');
    if (byTok) {
      if (hasCutVerb) {
        ops.push({ type: 'adjust_budget_delta', delta: -Math.abs(byTok.amount), source: `cut by ${byTok.raw}` });
      } else if (hasRaiseVerb) {
        ops.push({ type: 'adjust_budget_delta', delta: Math.abs(byTok.amount), source: `increase by ${byTok.raw}` });
      } else {
        issues.push({ code: 'ambiguous_by', message: `Should I add or subtract ${byTok.raw} from the current budget?` });
      }
      return { ops, issues };
    }

    // "add ₹2 lakh" / "₹2 lakh more" / "₹2 lakh less" / "subtract ₹1 lakh"
    const tok = tokens[tokens.length - 1];
    if (/\b(?:add|extra|additional|top\s+up)\b/i.test(low) || /\bmore\b/i.test(low)) {
      if (!/\bcreator|post\b/i.test(low) || hasBudgetWord || tok.explicitCurrency) {
        ops.push({ type: 'adjust_budget_delta', delta: Math.abs(tok.amount), source: `add ${tok.raw}` });
        return { ops, issues };
      }
    }
    if (/\b(?:subtract|deduct|trim|take\s+off)\b/i.test(low) || /\bless\b/i.test(low)) {
      ops.push({ type: 'adjust_budget_delta', delta: -Math.abs(tok.amount), source: `reduce by ${tok.raw}` });
      return { ops, issues };
    }

    // Negative literal amount
    if (tok.amount < 0) {
      issues.push({ code: 'negative_budget', message: `Budget cannot be negative (${tok.raw}). Enter ₹0 or a positive rupee amount.` });
      return { ops, issues };
    }

    // Ambiguous "cut budget ₹6 lakh" (missing "to" vs "by") when verb is cut/reduce/lower/raise/increase
    if ((hasCutVerb || hasRaiseVerb) && !hasSetVerb && !tok.prep.includes('cap') && !tok.prep.includes('limit') && !/\bunder\b|\bmax\b|\binstead\b/.test(low)) {
      ops.push({ type: 'adjust_budget_delta', delta: hasCutVerb ? -Math.abs(tok.amount) : Math.abs(tok.amount), ambiguous: true, source: tok.raw });
      return { ops, issues };
    }

    // Default absolute target ("budget ₹6L", "only have 6 lakh", "cap at 8L", "₹6,00,000")
    if (hasBudgetWord || hasSetVerb || tok.explicitCurrency) {
      ops.push({ type: 'set_budget', amount: tok.amount, source: tok.raw });
    }
    return { ops, issues };
  }

  function parseClauseCreators(clause, knownIds) {
    const creators = extractCreatorMentions(clause, knownIds);
    if (!creators.length) return { ops: [], unknown: [], questionCreators: [] };
    const low = clause.toLowerCase();
    const ops = [];
    const unknown = [];
    const questionCreators = [];

    // Check question-only creator references ("why not C0799?", "why was C0799 skipped?", "tell me about C1259")
    const isWhy = /\b(why\s+not|why\s+was|why\s+is|why\s+did|what\s+about|tell\s+me\s+about|explain|compare\s+with|compare\s+against|how\s+does\s+c\d+|info\s+on|details\s+on|instead\s+of)\b/i.test(low);
    const hasEditVerb = /\b(exclude|remove|drop|avoid|skip|block|ban|leave\s+out|omit|without|except|reject|include|pin|require|reserve|book|back|add|keep|retain|unblock|unexclude|unpin|bring\s+back|allow|don't|do\s+not|never|must)\b/i.test(low);

    if (isWhy && !/\b(exclude|remove|drop|block|ban|include|pin|require|unblock|unpin)\b/i.test(low)) {
      for (const c of creators) {
        if (knownIds.has(c.id)) questionCreators.push(c.id);
        else unknown.push(c.id);
      }
      return { ops, unknown, questionCreators };
    }

    // Determine action from negation-FIRST precedence
    let action = null;
    if (/\b(do\s+not|don't|never|cannot|can't|won't|shouldn't|must\s+not)\s+(?:ever\s+)?(?:exclude|remove|drop|block|ban|omit|skip|avoid|leave\s+out|reject)\b/i.test(low)) {
      action = 'unexclude_creator';
    } else if (/\b(do\s+not|don't|never|cannot|can't|won't|shouldn't|must\s+not|stop)\s+(?:ever\s+)?(?:require|pin|force)\b/i.test(low)) {
      action = 'unpin_creator';
    } else if (/\b(unpin|no\s+longer\s+require|don't\s+force|do\s+not\s+force)\b/i.test(low)) {
      action = 'unpin_creator';
    } else if (/\b(unblock|unexclude|bring\s+back|allow\s+back|re-?include|allow|restore)\b/i.test(low)) {
      action = 'unexclude_creator';
    } else if (/\b(do\s+not|don't|never|cannot|can't|won't|shouldn't|must\s+not|no\s+more|stop)\s+(?:ever\s+)?(?:include|pin|add|book|use|back|pick|keep|require|choose|select|reserve|support)\b/i.test(low)) {
      action = 'exclude_creator';
    } else if (/\b(exclude|remove|drop|avoid|skip|block|ban|leave\s+out|omit|without|except|reject|kick|cut\s+out|no\s+longer\s+use|swap\s+out)\b/i.test(low) || /\bno\s+C\s*[-#]?\s*\d+/i.test(clause) || /\bnot\s+C\s*[-#]?\s*\d+/i.test(clause)) {
      action = 'exclude_creator';
    } else if (/\b(include|pin|require|reserve|book|back|add|must\s+(?:have|include|use|back|book)|force|lock\s+in|keep|retain|pick|use|select|choose)\b/i.test(low)) {
      action = 'include_creator';
    } else if (hasEditVerb) {
      action = 'include_creator';
    }

    for (const c of creators) {
      if (!knownIds.has(c.id)) {
        unknown.push(c.id);
        continue;
      }
      if (action) ops.push({ type: action, id: c.id });
      else questionCreators.push(c.id);
    }
    return { ops, unknown, questionCreators };
  }

  function detectApprovalSignals(text) {
    const low = text.toLowerCase();
    const mentionsApprove = /\b(approve|approved|approving|approval|sign\s+off|signed\s+off|finalize|finalizing|lock\s+(?:this|the)\s+plan|confirm\s+(?:this|the)\s+plan|go\s+ahead\s+and\s+book)\b/i.test(low);
    if (!mentionsApprove) return { mentionsApprove: false, negated: false, question: false, explicit: false };

    const isNegated = /\b(do\s+not|don't|never|not\s+yet|not\s+ready|cannot|can't|won't|shouldn't|hold\s+off|wait\s+(?:to|before|on)|don't\s+go\s+ahead|without\s+approving|cancel|revoke|undo|unapprove|pause|stop|refuse|no\s+approval|not\s+approving|don't\s+finalize|do\s+not\s+finalize|don't\s+sign\s+off|do\s+not\s+sign\s+off|skip\s+approval|before\s+i\s+approve|before\s+approving)\b/i.test(low);
    const isQuestion = text.trim().endsWith('?')
      || /\b(how\s+(?:do|can|should|would)?\s*i\s+approve|how\s+to\s+approve|explain\s+how\s+(?:i|to)\s+approve|can\s+you\s+explain.*approve|what\s+happens\s+(?:if|when)\s+i\s+approve|should\s+i\s+approve|is\s+it\s+safe\s+to\s+approve|ready\s+to\s+approve\??|where\s+do\s+i\s+approve)\b/i.test(low);
    const isConditional = /\b(if|once|after|when|until|unless)\b.*\b(approve|sign\s+off|finalize)\b/i.test(low);

    return {
      mentionsApprove: true,
      negated: isNegated,
      question: isQuestion,
      explicit: !isNegated && !isQuestion && !isConditional,
    };
  }

  function detectQuestionType(text, approvalSignals, questionCreators) {
    const low = text.toLowerCase();
    if (approvalSignals.mentionsApprove && approvalSignals.question) return 'how_to_approve';
    if (/\b(how\s+(?:do|can|should)?\s*i\s+approve|how\s+to\s+approve|approval\s+process)\b/i.test(low)) return 'how_to_approve';
    if (approvalSignals.mentionsApprove && approvalSignals.negated) return 'stay_draft';
    if (questionCreators.length || /\b(why\s+not|why\s+was|why\s+did\s+you\s+skip|what\s+about\s+c\d+|compare\s+(?:this|alternative|with)|who\s+else)\b/i.test(low)) return 'why_creator';
    if (/\b(risk|risks|wrong|limit|limitations?|reliable|confidence|uncertain|range|interval|caveat|bias|accurate|accuracy|error|mae|coverage|reach|sales|demographics?|guarantee|trust)\b/i.test(low)) return 'risks';
    if (/\b(method|methodology|how\s+(?:does|did)\s+(?:the|this|you)|model|algorithm|knapsack|trend\s+scout|auditor|influencer\s+intel|how\s+are\s+(?:fees|prices|scores|picks)|how\s+it\s+works)\b/i.test(low)) return 'methodology';
    if (/\b(available\s+creators?|list\s+(?:all\s+)?creators?|show\s+(?:all\s+)?creators?|which\s+creators?\s+(?:are|do\s+you)\s+have|creator\s+ids?)\b/i.test(low)) return 'creator_list';
    if (/\b(summary|summarize|current\s+plan|how\s+much\s+(?:is\s+left|remains?|unallocated)|what\s+is\s+(?:my|the)\s+budget|remaining\s+budget|total\s+spend|status)\b/i.test(low)) return 'summary';
    return null;
  }

  // Validate and detect conflicts across all extracted operations atomically.
  function validateOperations(rawOps, context) {
    const issues = [];
    const deduped = [];
    const creatorActions = new Map();
    const budgetSets = [];
    const budgetAdjusts = [];
    const topicSets = [];

    for (const op of rawOps) {
      if (op.type.endsWith('_creator')) {
        if (!creatorActions.has(op.id)) creatorActions.set(op.id, new Set());
        creatorActions.get(op.id).add(op.type);
      } else if (op.type === 'set_budget') {
        budgetSets.push(op);
      } else if (op.type === 'adjust_budget_pct' || op.type === 'adjust_budget_delta' || op.type === 'scale_budget') {
        budgetAdjusts.push(op);
      } else if (op.type === 'set_topic') {
        topicSets.push(op);
      } else {
        deduped.push(op);
      }
    }

    // Check creator conflicts (e.g. include C0799 AND exclude C0799)
    for (const [id, actions] of creatorActions.entries()) {
      const hasInc = actions.has('include_creator');
      const hasExc = actions.has('exclude_creator');
      const hasUnexc = actions.has('unexclude_creator');
      const hasUnpin = actions.has('unpin_creator');
      if (hasInc && hasExc) {
        issues.push({
          code: 'creator_conflict',
          message: `You asked to both include and exclude ${id}. Should ${id} be included (required) or excluded?`,
        });
      } else if (hasInc && hasUnpin) {
        issues.push({
          code: 'creator_conflict',
          message: `You asked to both require and unpin ${id}. Should ${id} stay required or be optional?`,
        });
      } else if (hasExc && hasUnexc) {
        issues.push({
          code: 'creator_conflict',
          message: `You asked to both exclude and re-allow ${id}. Should ${id} be blocked or eligible?`,
        });
      } else {
        for (const a of actions) deduped.push({ type: a, id });
      }
    }

    // Check budget conflicts (e.g. two different target budgets, or both target + delta)
    const uniqueSetAmounts = [...new Set(budgetSets.map(b => b.amount))];
    if (uniqueSetAmounts.length > 1) {
      const formatted = uniqueSetAmounts.map(n => '₹' + n.toLocaleString('en-IN')).join(' and ');
      issues.push({
        code: 'budget_conflict',
        message: `You mentioned conflicting target budgets (${formatted}). Which budget should I apply?`,
      });
    } else if (uniqueSetAmounts.length === 1 && budgetAdjusts.length > 0) {
      issues.push({
        code: 'budget_conflict',
        message: `You gave both an absolute target budget (₹${uniqueSetAmounts[0].toLocaleString('en-IN')}) and a relative change (${budgetAdjusts[0].source}). Which one should I apply?`,
      });
    } else if (uniqueSetAmounts.length === 1) {
      deduped.push(budgetSets[0]);
    } else if (budgetAdjusts.length > 1) {
      // Allow sequential relative adjustments only if not contradictory? Better to ask if ambiguous.
      const hasAmbig = budgetAdjusts.some(b => b.ambiguous);
      if (hasAmbig) {
        issues.push({
          code: 'ambiguous_budget',
          message: `Did you mean to adjust the budget by ${budgetAdjusts[0].source} or set it to ${budgetAdjusts[0].source}?`,
        });
      } else {
        deduped.push(...budgetAdjusts);
      }
    } else if (budgetAdjusts.length === 1) {
      const adj = budgetAdjusts[0];
      if (adj.ambiguous && context?.hasPlan) {
        const cur = context.budget || 0;
        const absVal = Math.abs(adj.delta);
        const signWord = adj.delta < 0 ? 'reduce' : 'increase';
        issues.push({
          code: 'ambiguous_budget',
          message: `Do you want to ${signWord} the budget BY ₹${absVal.toLocaleString('en-IN')} (to ₹${Math.max(0, cur + adj.delta).toLocaleString('en-IN')}), or set the new budget TO ₹${absVal.toLocaleString('en-IN')}?`,
        });
      } else if (adj.type === 'adjust_budget_delta' && context?.hasPlan && context.budget + adj.delta < 0) {
        issues.push({
          code: 'negative_budget',
          message: `Reducing ₹${context.budget.toLocaleString('en-IN')} by ₹${Math.abs(adj.delta).toLocaleString('en-IN')} would go below ₹0. Please choose a smaller reduction or set the budget to ₹0.`,
        });
      } else {
        deduped.push(adj);
      }
    }

    if (topicSets.length) deduped.push(topicSets[topicSets.length - 1]);
    return { operations: deduped, issues };
  }

  function buildAudienceNote(audienceFlags) {
    if (!audienceFlags.length) return null;
    const labels = [...new Set(audienceFlags.map(f => f.label))];
    const examples = [...new Set(audienceFlags.map(f => `"${f.matched}"`))].join(', ');
    return `Demographic targeting requested (${labels.join(', ')}: ${examples}), but the June 2018 India trending-video archive has no viewer age, gender, student, or location data. Topic match is used as a proxy only; audience reach is unverified.`;
  }

  function localParse(rawInput, context = {}) {
    const hasPlan = Boolean(context.hasPlan);
    const availableTopics = Array.isArray(context.availableTopics) ? context.availableTopics : [];
    const availableCreators = Array.isArray(context.availableCreators) ? context.availableCreators : [];
    const knownIds = new Set(availableCreators);

    const text = normalizeText(rawInput);
    const entities = extractTypedEntities(text, knownIds);
    const approval = detectApprovalSignals(text);
    const hypothetical = isHypotheticalText(text);
    const questionFlag = isQuestionText(text);
    const topicInfo = detectTopic(text, availableTopics);
    const clauses = splitClauses(text);

    const rawOps = [];
    const issues = [];
    const unknownCreators = [];
    const questionCreators = [];

    for (const clause of clauses) {
      const b = parseClauseBudget(clause, knownIds);
      rawOps.push(...b.ops);
      issues.push(...b.issues);

      // Creator edits only apply cleanly if there is a plan OR user explicitly names a creator in a brief
      const c = parseClauseCreators(clause, knownIds);
      rawOps.push(...c.ops);
      for (const u of c.unknown) if (!unknownCreators.includes(u)) unknownCreators.push(u);
      for (const q of c.questionCreators) if (!questionCreators.includes(q)) questionCreators.push(q);
    }

    // Topic switching when manager explicitly says "switch topic to X" / "change to X" or starts a new launch brief
    const wantsNewBrief = !hasPlan || /\b(new\s+(?:brief|campaign|plan)|start\s+over|instead\s+launch|switch\s+(?:campaign|topic|product)\s+to|change\s+(?:the\s+)?(?:campaign|topic|product)\s+to|launching\s+a\s+new)\b/i.test(text);
    const isFreshLaunchVerb = /\b(launch|launching|promote|promoting|introducing|campaign\s+for)\b/i.test(text)
      && (topicInfo.topic || topicInfo.matchedTerm)
      && !hasPlan;

    // Also allow explicit topic change mid-conversation ("switch topic to Technology")
    if (hasPlan && /\b(switch|change|pivot|move)\s+(?:the\s+)?(?:topic|category|campaign)\s+(?:to|into)\b/i.test(text) && topicInfo.matchedTerm) {
      rawOps.push({ type: 'set_topic', topic: topicInfo.topic, note: topicInfo.note, exact: topicInfo.exact, matchedTerm: topicInfo.matchedTerm });
    }

    // Reset filters
    if (hasPlan && /\b(reset|clear)\s+(?:all\s+)?(?:exclusions?|blocks?|pins?|overrides?|filters?|constraints?)\b/i.test(text)) {
      rawOps.push({ type: 'reset_filters' });
    }

    // Guard unknown creators: surface as an explicit issue (never silently ignore!)
    if (unknownCreators.length) {
      const sampleList = availableCreators.slice(0, 6).join(', ');
      issues.push({
        code: 'unknown_creator',
        message: `Creator ${unknownCreators.join(', ')} is not in the active June 2018 snapshot. Use an available ID (e.g., ${sampleList}), or open Method & data for the full list.`,
      });
    }

    // Guard "Do not include C0799" when there's also a question? No, keep exclude!
    // Check if an actionless "explain" phrase appeared alongside or standalone
    const questionType = detectQuestionType(text, approval, questionCreators);

    // Validate atomically
    const validated = validateOperations(rawOps, context);
    const operations = validated.operations;
    const allIssues = [...issues, ...validated.issues];

    const audienceNote = buildAudienceNote(entities.audienceFlags);
    const parsedEntities = {
      ageRange: entities.ageRanges[0] || null,
      ageRanges: entities.ageRanges,
      audienceFlags: entities.audienceFlags,
      audienceNote,
      percentages: entities.percentages,
      dates: entities.dates,
      postCountMentioned: entities.counts.find(c => /post|video|creator|influencer|pick|slot|booking/i.test(c.raw))?.value ?? null,
      unknownCreators,
      topicInfo,
      negatedApprove: approval.mentionsApprove && approval.negated,
      explicitApprove: approval.explicit,
      questionApprove: approval.mentionsApprove && approval.question,
    };

    // Determine high-level kind
    let kind = 'clarify';
    let clarificationQuestion = null;
    let confidence = 'high';

    if (allIssues.length > 0) {
      kind = 'clarify';
      clarificationQuestion = allIssues[0].message;
      confidence = 'low';
    } else if (!hasPlan || wantsNewBrief || isFreshLaunchVerb) {
      const hasBudgetOp = operations.some(o => o.type === 'set_budget');
      const hasTopic = Boolean(topicInfo.topic || topicInfo.matchedTerm || BROAD_BRIEF_RE.test(text));
      if (!hasTopic && !hasBudgetOp) {
        kind = 'clarify';
        confidence = 'low';
        clarificationQuestion = 'What product or category are you launching, and what is your budget (e.g., “Launch skincare with ₹10 lakh”)?';
      } else if (!hasTopic && hasBudgetOp && !BROAD_BRIEF_RE.test(text)) {
        kind = 'clarify';
        confidence = 'low';
        clarificationQuestion = 'Got your budget. Which product or category are you launching (e.g., skincare, tech, education, music, sport, or open brief across all topics)?';
      } else {
        kind = 'new_brief';
        confidence = topicInfo.exact ? 'high' : 'medium';
      }
    } else if (hypothetical && (operations.length > 0 || questionCreators.length > 0)) {
      kind = 'hypothetical';
      confidence = 'high';
    } else if (approval.question && operations.length === 0) {
      kind = 'question';
      confidence = 'high';
    } else if (approval.negated && operations.length === 0) {
      kind = 'question';
      confidence = 'high';
    } else if (operations.length > 0) {
      // If user combined an edit AND explicit approval ("exclude C1259 and approve"),
      // apply the edit safely and STAY in draft so manager reviews changed mix first!
      kind = 'edit';
      confidence = 'high';
    } else if (approval.explicit && !questionFlag) {
      kind = 'approve';
      confidence = 'high';
    } else if (questionType) {
      kind = 'question';
      confidence = 'high';
    } else if (questionCreators.length > 0) {
      kind = 'question';
      confidence = 'high';
    } else if (questionFlag) {
      kind = 'question';
      confidence = 'medium';
    } else {
      kind = 'clarify';
      confidence = 'low';
      clarificationQuestion = 'I am not sure what change you want. You can ask a question, compare a creator (e.g., “Why not C0799?”), exclude/include a creator, change the budget (e.g., “Cut by 20%” or “Cut to ₹6L”), or approve the plan.';
    }

    // Legacy `intent` field for backward compatibility with existing scripts/tests
    const legacyIntent = (() => {
      if (kind === 'new_brief') return 'plan';
      if (kind === 'approve') return 'approve';
      if (kind === 'hypothetical') return 'compare';
      if (kind === 'question') {
        if (questionType === 'why_creator') return 'compare';
        return 'explain';
      }
      if (kind === 'edit') {
        if (operations.some(o => o.type === 'exclude_creator')) return 'exclude';
        if (operations.some(o => o.type === 'include_creator')) return 'include';
        if (operations.some(o => /budget/.test(o.type))) return 'budget';
      }
      return 'clarify';
    })();

    return {
      kind,
      intent: legacyIntent,
      topic: topicInfo.topic,
      questionType: questionType || (kind === 'question' ? 'general_info' : null),
      questionCreators,
      operations,
      entities: parsedEntities,
      issues: allIssues,
      clarificationQuestion,
      confidence,
      engine: 'Offline parser (LLM unavailable)',
      llmUsed: false,
      llmFallbackReason: null,
      raw: String(rawInput || ''),
      normalized: text,
      noteAfterEdit: (kind === 'edit' && approval.explicit)
        ? 'Your edit was applied, and the plan remains in draft so you can review the updated mix before approving.'
        : null,
    };
  }

  // Convenience backward-compatible wrapper: local(s, hasPlan, availableTopics, availableCreators)
  function local(s, hasPlan = false, availableTopics = [], availableCreators = []) {
    return localParse(s, { hasPlan, availableTopics, availableCreators });
  }

  // Strict validator for LLM JSON responses: never lets the LLM bypass negation,
  // invent creator IDs, hallucinate ungrounded numbers, or trigger unauthorized approval.
  function validateLLMResponse(llmJson, localFallback, context) {
    if (!llmJson || typeof llmJson !== 'object') return { ok: false, reason: 'Invalid JSON object' };
    const allowedKinds = new Set(['new_brief', 'edit', 'hypothetical', 'question', 'approve', 'clarify']);
    if (!allowedKinds.has(llmJson.kind)) return { ok: false, reason: 'Unsupported kind' };

    // Safety rail 1: NEVER allow LLM to override explicit negated approval or approval question!
    if (llmJson.kind === 'approve' && (localFallback.entities.negatedApprove || localFallback.entities.questionApprove || isQuestionText(localFallback.normalized))) {
      return { ok: false, reason: 'Blocked unsafe approval override' };
    }
    // Safety rail 2: If there is a compound edit + approve, stay in edit (draft)
    if (llmJson.kind === 'approve' && localFallback.operations.length > 0) {
      return { ok: false, reason: 'Blocked approval when edits are present' };
    }
    // Safety rail 3: NEVER allow LLM to flip an explicit hypothetical ("what if") into a mutating edit!
    if (isHypotheticalText(localFallback.normalized) && llmJson.kind === 'edit') {
      return { ok: false, reason: 'Blocked mutating edit on hypothetical' };
    }
    // Safety rail 4: NEVER allow LLM to drop an explicit deterministic conflict or unknown creator error!
    if (localFallback.issues.length > 0 && llmJson.kind !== 'clarify') {
      return { ok: false, reason: 'Preserved deterministic validation conflict' };
    }
    // Safety rail 5: Verify every LLM creator op exists in known pool and doesn't violate local negation
    const knownIds = new Set(context.availableCreators || []);
    const validatedOps = [];
    if (Array.isArray(llmJson.operations)) {
      for (const op of llmJson.operations) {
        if (!op || typeof op !== 'object') continue;
        if (['exclude_creator', 'include_creator', 'unexclude_creator', 'unpin_creator'].includes(op.type)) {
          if (typeof op.id !== 'string' || !knownIds.has(op.id)) {
            return { ok: false, reason: `Unknown creator ID from LLM: ${op.id}` };
          }
          // Block LLM flipping "do not include C0799" into include_creator!
          const localOp = localFallback.operations.find(lo => lo.id === op.id);
          if (localOp && localOp.type === 'exclude_creator' && op.type === 'include_creator') {
            return { ok: false, reason: `Blocked negation reversal for ${op.id}` };
          }
          validatedOps.push({ type: op.type, id: op.id });
        } else if (op.type === 'set_budget') {
          const val = Number(op.amount);
          // Must match a code-extracted money token (prevents hallucinated numbers!)
          const entities = extractTypedEntities(localFallback.normalized);
          const moneyTokens = extractMoneyTokens(entities.maskedText).map(t => t.amount);
          if (!Number.isSafeInteger(val) || val < 0 || !moneyTokens.includes(val)) {
            return { ok: false, reason: `Ungrounded budget amount from LLM: ${op.amount}` };
          }
          validatedOps.push({ type: 'set_budget', amount: val, source: `₹${val.toLocaleString('en-IN')}` });
        } else if (op.type === 'adjust_budget_pct') {
          const pct = Number(op.pct);
          const entities = extractTypedEntities(localFallback.normalized);
          const validPcts = entities.percentages.map(p => Math.abs(p.value));
          if (!Number.isFinite(pct) || !validPcts.includes(Math.abs(pct))) {
            return { ok: false, reason: `Ungrounded percentage from LLM: ${op.pct}` };
          }
          validatedOps.push({ type: 'adjust_budget_pct', pct, source: `${pct}%` });
        } else if (op.type === 'scale_budget') {
          const f = Number(op.factor);
          if (![0.25, 0.5, 2, 3].includes(f)) return { ok: false, reason: `Unsupported scale factor: ${f}` };
          validatedOps.push({ type: 'scale_budget', factor: f, source: `×${f}` });
        } else if (op.type === 'adjust_budget_delta') {
          const d = Number(op.delta);
          const entities = extractTypedEntities(localFallback.normalized);
          const moneyTokens = extractMoneyTokens(entities.maskedText).map(t => Math.abs(t.amount));
          if (!Number.isSafeInteger(d) || !moneyTokens.includes(Math.abs(d))) {
            return { ok: false, reason: `Ungrounded budget delta from LLM: ${op.delta}` };
          }
          validatedOps.push({ type: 'adjust_budget_delta', delta: d, source: `₹${Math.abs(d).toLocaleString('en-IN')}` });
        } else if (op.type === 'set_topic') {
          if (op.topic === null || (context.availableTopics || []).includes(op.topic)) {
            validatedOps.push({ type: 'set_topic', topic: op.topic });
          }
        }
      }
    }

    // Check topic grounding
    const chosenTopic = (context.availableTopics || []).includes(llmJson.topic)
      ? llmJson.topic
      : (llmJson.topic === null ? localFallback.topic : localFallback.topic);

    // Atomic conflict validation on LLM ops too
    const finalOps = validatedOps.length ? validatedOps : localFallback.operations;
    const rechecked = validateOperations(finalOps, context);
    if (rechecked.issues.length) {
      return {
        ok: true,
        result: {
          ...localFallback,
          kind: 'clarify',
          intent: 'clarify',
          operations: [],
          issues: rechecked.issues,
          clarificationQuestion: rechecked.issues[0].message,
          engine: 'Browser LanguageModel + deterministic validators',
          llmUsed: true,
          llmFallbackReason: null,
        },
      };
    }

    const qTypes = new Set(['how_to_approve', 'why_creator', 'risks', 'methodology', 'summary', 'creator_list', 'stay_draft', 'general_info']);
    const qType = qTypes.has(llmJson.questionType) ? llmJson.questionType : localFallback.questionType;
    const qCreators = Array.isArray(llmJson.questionCreators)
      ? llmJson.questionCreators.filter(id => knownIds.has(id))
      : localFallback.questionCreators;

    // Never drop deterministic clarification when local had zero topic/budget on a new brief
    const finalKind = (!context.hasPlan && llmJson.kind === 'new_brief' && !chosenTopic && !rechecked.operations.length && !BROAD_BRIEF_RE.test(localFallback.normalized))
      ? 'clarify'
      : llmJson.kind;

    return {
      ok: true,
      result: {
        ...localFallback,
        kind: finalKind,
        intent: finalKind === 'new_brief' ? 'plan' : finalKind === 'hypothetical' ? 'compare' : localFallback.intent,
        topic: chosenTopic,
        questionType: qType,
        questionCreators: qCreators.length ? qCreators : localFallback.questionCreators,
        operations: rechecked.operations,
        clarificationQuestion: finalKind === 'clarify'
          ? (typeof llmJson.clarificationQuestion === 'string' && llmJson.clarificationQuestion.trim()
            ? llmJson.clarificationQuestion.trim()
            : localFallback.clarificationQuestion)
          : null,
        llmSummary: typeof llmJson.summary === 'string' ? llmJson.summary.trim() : null,
        confidence: finalKind === 'clarify' ? 'low' : 'high',
        engine: 'Browser LanguageModel + deterministic validators',
        llmUsed: true,
        llmFallbackReason: null,
      },
    };
  }

  function buildLLMPrompt(text, context) {
    const summary = {
      hasPlan: Boolean(context.hasPlan),
      currentBudgetINR: context.budget ?? null,
      currentTopic: context.topic ?? null,
      currentPicks: context.picks ?? [],
      blockedCreators: context.blocked ?? [],
      pinnedCreators: context.pinned ?? [],
      approved: Boolean(context.approved),
      availableTopics: context.availableTopics ?? [],
      availableCreators: context.availableCreators ?? [],
    };
    return [
      'You are the structured intent interpreter for Spend It Right, a campaign budget planner.',
      'Read the manager message together with the current plan state and return ONLY valid JSON.',
      'Allowed JSON schema:',
      '{"kind":"new_brief|edit|hypothetical|question|approve|clarify","topic":"<from availableTopics or null>","questionType":"how_to_approve|why_creator|risks|methodology|summary|creator_list|stay_draft|general_info|null","questionCreators":["C0000"],"operations":[{"type":"exclude_creator|include_creator|unexclude_creator|unpin_creator","id":"C0000"},{"type":"set_budget","amount":600000},{"type":"adjust_budget_pct","pct":-20},{"type":"adjust_budget_delta","delta":-200000},{"type":"scale_budget","factor":0.5},{"type":"set_topic","topic":"Beauty & style"}],"clarificationQuestion":null,"summary":"short one-sentence note"}',
      'Rules:',
      '1. Never calculate prices, totals, forecasts, ranges, or remaining budget.',
      '2. Distinguish questions ("how do I approve?"), negations ("don\'t approve", "do not include C0799"), hypotheticals ("what if we cut in half?"), edits, and explicit approval.',
      '3. A message can include multiple operations (e.g. exclude C1259 and set budget to 600000). Return all of them.',
      '4. Never confuse ages (18-24), dates, percentages, or post counts with money.',
      '5. For "from X to Y", the target budget is Y. For "cut by 20%", pct is -20.',
      '6. Only output creator IDs from availableCreators.',
      'Context: ' + JSON.stringify(summary),
      'Message: ' + JSON.stringify(text),
    ].join('\n');
  }

  async function withTimeout(promise, ms, label) {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label)), ms); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  let cachedUnavailableReason = null;

  async function interpretWithContext(s, context = {}, llmClient = null) {
    const fallback = localParse(s, context);
    const lm = llmClient || globalThis.LanguageModel || null;
    if (!lm) {
      return { ...fallback, llmFallbackReason: 'No browser LanguageModel available' };
    }
    if (!llmClient && cachedUnavailableReason) {
      return { ...fallback, llmFallbackReason: cachedUnavailableReason };
    }
    let session = null;
    try {
      if (typeof lm.availability === 'function') {
        const status = await withTimeout(lm.availability(), 1200, 'LanguageModel availability check timed out');
        if (status !== 'available') {
          const reason = `LanguageModel availability: ${status}`;
          if (!llmClient) cachedUnavailableReason = reason;
          return { ...fallback, llmFallbackReason: reason };
        }
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4500);
      try {
        session = await withTimeout(lm.create({ signal: controller.signal }), 2500, 'LanguageModel create timed out');
        const prompt = buildLLMPrompt(s, context);
        const rawOut = await withTimeout(session.prompt(prompt, { signal: controller.signal }), 4500, 'LanguageModel prompt timed out');
        const cleaned = String(rawOut || '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
        const parsed = JSON.parse(cleaned);
        const validated = validateLLMResponse(parsed, fallback, context);
        if (!validated.ok) {
          return { ...fallback, llmFallbackReason: validated.reason };
        }
        return validated.result;
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      const msg = err?.message || 'LLM call failed';
      if (!llmClient && /availability check timed out/i.test(msg)) cachedUnavailableReason = msg;
      return { ...fallback, llmFallbackReason: msg };
    } finally {
      try { session?.destroy?.(); } catch {}
    }
  }

  // Backward-compatible signature: interpret(s, hasPlanOrContext, availableTopics, availableCreators)
  async function interpret(s, hasPlanOrContext, availableTopics = [], availableCreators = []) {
    const ctx = (hasPlanOrContext && typeof hasPlanOrContext === 'object')
      ? hasPlanOrContext
      : { hasPlan: Boolean(hasPlanOrContext), availableTopics, availableCreators };
    return interpretWithContext(s, ctx);
  }

  const topics = TOPIC_LEXICON.map(e => e.topic);

  globalThis.BriefLanguage = {
    interpret,
    interpretWithContext,
    local,
    localParse,
    amount,
    normalizeText,
    extractTypedEntities,
    extractMoneyTokens,
    detectTopic,
    validateOperations,
    validateLLMResponse,
    buildLLMPrompt,
    topics,
  };
})();
