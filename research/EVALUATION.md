# Spend It Right — Model & Replay Evaluation Report

## 1. Chronological Split & Leakage Controls

Dataset: `research/posts.csv` — 10,393 unique trending YouTube videos from 1,299 anonymized India accounts (DataSnaek CC0 archive). Every observation records views **exactly two UTC calendar dates** after publication, conditional on entering India's trending chart.

| Split | Rule | Posts | Date Range |
| --- | --- | --- | --- |
| Training | `observed < 2018-04-01` | 7,755 | through 2018-03-31 |
| Calibration (conformal 80% range) | `published >= 2018-04-01` and `observed < 2018-05-01` | 895 | 2018-04-01 to 2018-04-28 |
| Test (untouched holdout) | `published >= 2018-05-01` | 1,571 | 2018-05-01 to 2018-06-12 |
| Purged boundary posts | Spans split cutoff | 172 | excluded |

Feature extraction permits only observations with `observed < target.published`.

## 2. Reproducibility Note (scikit-learn Version)

The original submission pinned `scikit-learn==1.8.0` and reported test `modelMAE = 481,467`, `coverage = 81.6%`, `widthMedian = 778,694`. In the current evaluation environment (`scikit-learn 1.9.0`, `numpy 2.4.4`, `pandas 3.0.1`), running `python research/train.py` deterministically yields `modelMAE = 479,795`, `coverage = 82.5%`, `widthMedian = 793,406` (`calLogRadius = 0.93526`). All metrics below come directly from `research/metrics.json`.

## 3. Why Recent Average Slightly Beat the Model on Overall Linear MAE

On the 1,571-post test set:

| Metric | Trained HGB (log-median) | Recent 5-post mean | Recent 5-post median |
| --- | ---: | ---: | ---: |
| Overall linear MAE (views) | 479,795 | **469,035** | 480,901 |
| Median absolute error (MedAE) | **143,205** | 158,930 | 143,329 |
| Log-scale MAE | **0.5367** | 0.5406 | 0.5497 |
| Mean error (bias: pred − actual) | −236,089 | **−81,856** | −162,156 |
| Median ratio (pred / actual) | 1.030 | 1.052 | 0.967 |

### Outcome-Decile Breakdown (Test Set, n = 1,571)

| Outcome slice | n | Trained HGB MAE | Recent mean MAE | Winner |
| --- | ---: | ---: | ---: | --- |
| Bottom 50% actual views | 786 | **126,118** | 148,723 | Trained model (+22.6k better) |
| Middle 40% actual views | 627 | **360,661** | 418,415 | Trained model (+57.8k better) |
| Top 10% viral tail | 158 | 2,711,992 | **2,263,365** | Recent mean (+448.6k better) |

### History-Length Breakdown (Test Set)

| History bucket | n | Trained HGB MAE | Recent mean MAE |
| --- | ---: | ---: | ---: |
| Cold-start (0 prior) | 89 | 785,745 | **773,684** |
| Thin (1–2 prior) | 145 | **730,640** | 740,916 |
| Early (3–5 prior) | 217 | **571,431** | 575,118 |
| Mid (6–20 prior) | 525 | 409,971 | **377,603** |
| Established (21+ prior) | 595 | 401,090 | **399,196** |

**Root cause:** The model minimizes quantile (`q=0.5`) loss in `log1p(views)` space and inverts with `expm1`. For right-skewed video views, the conditional median is substantially smaller than the conditional mean (**Jensen’s inequality**). Consequently, the model achieves lower typical error (MedAE, log-MAE, bottom 90% of videos), while arithmetic `recent_mean` stays closer to the right tail on the top 10% viral hits. That single 10% tail contributes `(158 × 448,627) / 1,571 = +45,120` views to the model’s overall linear MAE — more than accounting for the entire `10,760`-view gap.

## 4. Model Selection on Inner Train/Validation (Test Untouched)

To evaluate improvements without peeking at the May–June test set, we split the pre-April data into `inner_train` (`observed < 2018-03-01`, n=6,380) and `inner_val` (`2018-03-01` to `2018-03-29`, n=1,318):

| Candidate | Val MAE | Val MedAE | Val Log-MAE |
| --- | ---: | ---: | ---: |
| Recent 5-post mean | 481,470 | — | 0.6189 |
| Recent 5-post median | 475,107 | — | 0.6282 |
| **HGB quantile=0.5 (selected & preserved)** | **462,569** | 134,705 | **0.5925** |
| HGB absolute_error (log) | 463,870 | 133,090 | 0.5957 |
| HGB quantile=0.5 (31 leaves) | 468,111 | 134,689 | 0.5955 |
| HGB squared_error (log) | 470,331 | 141,837 | 0.6029 |

Additional experiments (enriched EMA/volatility/recency features, linear-scale loss, Duan smearing, and 50/50 blending) did not beat the baseline `HGB quantile=0.5` on inner validation MAE (`463,204` to `572,473`). Therefore, the original `HGB quantile=0.5` model is honestly preserved without post-hoc test tuning.

## 5. Same-Budget 6-Week Replay (3-Way Comparison)

Six consecutive 7-day periods starting `2018-05-01`, **₹10 lakh/week**, identical simulated fees, identical 7 MICA-matched accounts (`research/subscribers.csv`), and identical credit rule (first observed trending upload that week, else 0). Full weekly records are in `research/replay.json`.

| Strategy | Observed Views | Total Spend | Wins vs Followers | Notes |
| --- | ---: | ---: | ---: | --- |
| **Trained planner (HGB + knapsack)** | **47,709,566** | ₹55.80L | 5 / 6 | Identical picks to recent avg in 5 of 6 weeks |
| **Recent-average knapsack** | **48,041,906** | ₹55.80L | 6 / 6 | Won Week 3 (+332,340 views) |
| **Recent-average (risk+trend adj.)** | **48,041,906** | ₹55.80L | 6 / 6 | Same picks as raw recent-avg knapsack |
| **Most-followed (subscribers)** | 33,853,511 | ₹56.40L | — | Baseline |

**Exact Week 3 difference (`2018-05-15`):** `C0255` and `C1037` tied at simulated fee `₹2.3L`.
- Trained model scored `C0255` (`906,511`) above `C1037` (`715,360`). Actual: `C0255` absent (`0`), `C1037` posted (`332,340`).
- Recent 5-post average scored `C1037` (`800,662`) above `C0255` (`797,667`) — a **2,995-view margin** — flipping that single slot and producing the entire `332,340`-view lead.

### Broader Pool Sensitivity (All Active Creators ≥3 Posts, avg 402/week)

| Weekly Budget | Trained Planner | Recent Avg (raw) | Recent Avg (risk+trend adj.) | Model Wins vs Recent |
| ---: | ---: | ---: | ---: | ---: |
| ₹6,00,000 | 39,973,150 | **54,120,893** | 43,123,207 | 1 / 6 |
| ₹10,00,000 | **86,809,260** | 63,150,252 | 63,150,252 | 4 / 6 |
| ₹20,00,000 | 106,661,609 | 116,821,319 | **124,934,635** | 3 / 6 |

**Honest takeaway:** Across a small 7-account pool and only 6 weeks, the trained planner strongly beats subscriber-count ranking (+40.9% views on lower spend) and performs nearly identically to recent-average ranking (losing by 0.7% from one 3k-view tiebreak). In the wider 402-creator pool, relative rankings vary materially by budget level, so more recent, non-trending-selected sponsorship data is needed before claiming broad superiority over simple recency heuristics.

## 6. Blinded Language-Model Baseline

- **Sample size:** `n = 16` established-account test posts selected without peeking at outcomes (`numpy.random.default_rng(2027)`).
- **Inputs file:** `research/llm_inputs.csv` (columns: `post, topic, previous_posts, recent_mean, recent_median, recent_q75, last_views, topic_median, prior_topic_posts, weekday, topic_momentum`).
- **Frozen outputs:** `research/llm_predictions.csv` (unaided numeric day-two view guesses).
- **Model documentation caveat:** The original repository bundle recorded these frozen guesses from a separate unaided language-model session but did **not** log the exact external model identifier or verbatim prompt wrapper. We preserve the frozen file honestly without fabricating a model name.
- **Comparison on the same 16 rows:** Trained HGB MAE = **491,405** (`sklearn 1.9.0`; `485,778` in `1.8.0`), LLM guess MAE = **748,770**, Recent-average MAE = **757,074**. Sixteen rows are illustrative only.
