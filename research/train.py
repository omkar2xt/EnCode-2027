"""Fit a median regression model, calibrate prediction intervals and evaluate later posts.

Includes:
- Strict chronological split with boundary purging (train < 2018-04-01, cal April, test May 1 - June 12)
- Inner train/validation selection log (train < 2018-03-01, val March) without touching test
- Honest diagnostic breakdown (MAE, MedAE, log-MAE, bias, history buckets, viral top-10% tail)
- Same-budget 6-week replay comparing Trained Planner vs Most-Followed vs Recent-Average (7 matched accounts)
- Broader 6-week multi-budget replay (all active creators with >=3 prior posts)
- Frozen 16-post blinded LLM baseline comparison
"""
import os
for k in ['OPENBLAS_NUM_THREADS', 'OMP_NUM_THREADS', 'MKL_NUM_THREADS']:
    os.environ[k] = '1'
from datetime import date, timedelta
from pathlib import Path
import argparse
import json
import math
import numpy as np
import pandas as pd
import sklearn
from sklearn.ensemble import HistGradientBoostingRegressor
from analysis_core import FEATURES, TOPICS, History, candidate, choose, snapshot, transformed

ROOT = Path(__file__).resolve().parent
VAL_START = date(2018, 3, 1)
CAL = date(2018, 4, 1)
TEST = date(2018, 5, 1)
AS_OF = date(2018, 6, 15)


class Model:
    def __init__(self, **overrides):
        params = dict(
            loss='quantile', quantile=.5, learning_rate=.065,
            max_iter=120, max_leaf_nodes=15, min_samples_leaf=35,
            l2_regularization=2, early_stopping=False, random_state=19,
        )
        params.update(overrides)
        self.estimator = HistGradientBoostingRegressor(**params)

    def fit(self, x, y):
        self.estimator.fit(x, np.log1p(y))

    def predict(self, x):
        return np.maximum(0, np.expm1(self.estimator.predict(x)))


def mae(estimate, actual):
    return round(float(np.mean(np.abs(estimate - actual))))


def medae(estimate, actual):
    return round(float(np.median(np.abs(estimate - actual))))


def log_mae(estimate, actual):
    return round(float(np.mean(np.abs(np.log1p(np.maximum(0, estimate)) - np.log1p(actual)))), 4)


def inner_validation_check(x, y, raw, rows):
    """Compare candidate configurations on inner train/val only (before April; test untouched)."""
    inner_train = np.asarray([r.observed < VAL_START for r in rows])
    inner_val = np.asarray([r.published >= VAL_START and r.observed < CAL for r in rows])
    results = [
        dict(name='Recent 5-post mean', valMAE=mae(raw[inner_val, 1], y[inner_val]),
             valMedAE=medae(raw[inner_val, 1], y[inner_val]),
             valLogMAE=log_mae(raw[inner_val, 1], y[inner_val])),
        dict(name='Recent 5-post median', valMAE=mae(raw[inner_val, 2], y[inner_val]),
             valMedAE=medae(raw[inner_val, 2], y[inner_val]),
             valLogMAE=log_mae(raw[inner_val, 2], y[inner_val])),
    ]
    specs = [
        ('HGB quantile=0.5 (selected)', dict(loss='quantile', quantile=0.5, learning_rate=0.065, max_iter=120, max_leaf_nodes=15, min_samples_leaf=35, l2_regularization=2)),
        ('HGB squared_error (log)', dict(loss='squared_error', learning_rate=0.05, max_iter=150, max_leaf_nodes=15, min_samples_leaf=35, l2_regularization=3)),
        ('HGB absolute_error (log)', dict(loss='absolute_error', learning_rate=0.05, max_iter=150, max_leaf_nodes=15, min_samples_leaf=35, l2_regularization=3)),
        ('HGB quantile=0.5 (31 leaves)', dict(loss='quantile', quantile=0.5, learning_rate=0.04, max_iter=200, max_leaf_nodes=31, min_samples_leaf=25, l2_regularization=4)),
    ]
    for name, params in specs:
        m = Model(**params)
        m.fit(x[inner_train], y[inner_train])
        pv = m.predict(x[inner_val])
        results.append(dict(name=name, valMAE=mae(pv, y[inner_val]),
                            valMedAE=medae(pv, y[inner_val]),
                            valLogMAE=log_mae(pv, y[inner_val])))
    return dict(trainCount=int(inner_train.sum()), valCount=int(inner_val.sum()),
                valWindow='2018-03-01 to 2018-03-29', candidates=results)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--blind-only', action='store_true')
    parser.add_argument('--no-write-model', action='store_true',
                        help='Compute evaluation artifacts without overwriting dist/model.js')
    args = parser.parse_args()
    df = pd.read_csv(ROOT / 'posts.csv', parse_dates=['published', 'observed'])
    for key in ['published', 'observed']:
        df[key] = df[key].dt.date
    rows = list(df.sort_values(['published', 'post']).itertuples(index=False))
    hist = History()
    ei = 0
    X = []
    for p in rows:
        while ei < len(rows) and rows[ei].observed < p.published:
            hist.add(rows[ei])
            ei += 1
        X.append(hist.features(p.creator, p.topic, p.published))
    y = np.asarray([r.views for r in rows])
    x = transformed(X)
    raw = np.array(X)
    train = np.asarray([r.observed < CAL for r in rows])
    cal = np.asarray([r.published >= CAL and r.observed < TEST for r in rows])
    test = np.asarray([r.published >= TEST for r in rows])
    eligible = np.flatnonzero(test & (raw[:, 0] > 0))
    # Fixed random sample of established-creator test posts selected without using outcomes.
    sample = np.sort(np.random.default_rng(2027).choice(eligible, 16, replace=False))
    blind = pd.DataFrame(raw[sample, :9], columns=FEATURES[:9]).round(2)
    blind.insert(0, 'topic', [rows[i].topic for i in sample])
    blind.insert(0, 'post', [rows[i].post for i in sample])
    blind.to_csv(ROOT / 'llm_inputs.csv', index=False)
    if args.blind_only:
        return

    inner_val = inner_validation_check(x, y, raw, rows)

    model = Model()
    model.fit(x[train], y[train])
    yh = model.predict(x)
    residuals = np.abs(np.log1p(y[cal]) - np.log1p(yh[cal]))
    q = float(np.sort(residuals)[min(len(residuals) - 1, math.ceil((len(residuals) + 1) * .8) - 1)])
    lo = np.maximum(0, np.expm1(np.log1p(yh) - q))
    hi = np.expm1(np.log1p(yh) + q)

    matched = np.flatnonzero(test & (raw[:, 0] > 0))
    top10_cut = float(np.quantile(y[test], .9))
    p50_cut = float(np.quantile(y[test], .5))

    def bucket_stats(mask):
        return dict(
            count=int(np.sum(mask)),
            modelMAE=mae(yh[mask], y[mask]),
            recentMeanMAE=mae(raw[mask, 1], y[mask]),
            recentMedianMAE=mae(raw[mask, 2], y[mask]),
            modelLogMAE=log_mae(yh[mask], y[mask]),
            recentMeanLogMAE=log_mae(raw[mask, 1], y[mask]),
        )

    diagnostics = dict(
        sklearnVersion=sklearn.__version__,
        modelMedAE=medae(yh[test], y[test]),
        recentMeanMedAE=medae(raw[test, 1], y[test]),
        recentMedianMAE=mae(raw[test, 2], y[test]),
        recentMedianMedAE=medae(raw[test, 2], y[test]),
        modelLogMAE=log_mae(yh[test], y[test]),
        recentMeanLogMAE=log_mae(raw[test, 1], y[test]),
        recentMedianLogMAE=log_mae(raw[test, 2], y[test]),
        modelMeanError=round(float(np.mean(yh[test] - y[test]))),
        recentMeanError=round(float(np.mean(raw[test, 1] - y[test]))),
        modelMedianRatio=round(float(np.median(yh[test] / np.maximum(1, y[test]))), 3),
        recentMedianRatio=round(float(np.median(raw[test, 1] / np.maximum(1, y[test]))), 3),
        byOutcome=dict(
            bottom50=bucket_stats(test & (y <= p50_cut)),
            middle40=bucket_stats(test & (y > p50_cut) & (y < top10_cut)),
            top10Viral=bucket_stats(test & (y >= top10_cut)),
        ),
        byHistory=dict(
            cold0=bucket_stats(test & (raw[:, 0] == 0)),
            thin1to2=bucket_stats(test & (raw[:, 0] >= 1) & (raw[:, 0] <= 2)),
            early3to5=bucket_stats(test & (raw[:, 0] >= 3) & (raw[:, 0] <= 5)),
            mid6to20=bucket_stats(test & (raw[:, 0] >= 6) & (raw[:, 0] <= 20)),
            established21plus=bucket_stats(test & (raw[:, 0] >= 21)),
        ),
        innerValidation=inner_val,
    )

    metrics = dict(
        posts=len(rows), creators=int(df.creator.nunique()),
        train=int(train.sum()), cal=int(cal.sum()),
        test=int(test.sum()), purged=int((~(train | cal | test)).sum()),
        modelMAE=mae(yh[test], y[test]),
        recentMAE=mae(raw[test, 1], y[test]),
        knownTest=len(matched),
        knownModelMAE=mae(yh[matched], y[matched]),
        knownRecentMAE=mae(raw[matched, 1], y[matched]),
        confidence=.8,
        coverage=round(float(np.mean((lo[test] <= y[test]) & (y[test] <= hi[test]))), 4),
        widthMedian=round(float(np.median(hi[test] - lo[test]))),
        calLogRadius=round(q, 5),
        coldCount=int((test & (raw[:, 0] == 0)).sum()),
        coldMAE=mae(yh[test & (raw[:, 0] == 0)], y[test & (raw[:, 0] == 0)]),
        highTailMAE=mae(yh[test & (y >= top10_cut)], y[test & (y >= top10_cut)]),
        sampleModelMAE=mae(yh[sample], y[sample]),
        sampleRecentMAE=mae(raw[sample, 1], y[sample]),
        llmSample=len(sample),
        llmSeed=2027,
        llmModelNote='External unaided language-model session from original submission; exact model ID was not logged in the original repository bundle.',
        llmPromptFile='research/llm_inputs.csv',
        trainingThrough=max(r.observed for i, r in enumerate(rows) if train[i]).isoformat(),
        calibrationWindow='2018-04-01 to 2018-04-28',
        testWindow='2018-05-01 to 2018-06-12',
    )
    answer_path = ROOT / 'llm_predictions.csv'
    if answer_path.exists():
        guesses = pd.read_csv(answer_path).set_index('post').loc[[rows[i].post for i in sample], 'views'].to_numpy()
        metrics['llmMAE'] = mae(guesses, y[sample])

    probs = pd.DataFrame([dict(
        post=rows[i].post, published=rows[i].published, creator=rows[i].creator,
        topic=rows[i].topic, actual=int(y[i]), predicted=round(yh[i]),
        low=round(lo[i]), high=round(hi[i]), recent=round(raw[i, 1]),
    ) for i in np.flatnonzero(test)])
    probs.to_csv(ROOT / 'heldout_predictions.csv', index=False)

    metrics['replay'] = replay(rows, model, q)
    metrics['broaderReplay'] = broader_replay(rows, model)
    metrics['diagnostics'] = diagnostics

    (ROOT / 'metrics.json').write_text(json.dumps(metrics, indent=2) + '\n')
    if not args.no_write_model:
        history = snapshot(rows, AS_OF)
        active = {}
        for creator, history_rows in history.channel.items():
            if len(history_rows) < 3 or (AS_OF - history_rows[-1].observed).days > 45:
                continue
            topic, count = history.channel_topics[creator].most_common(1)[0]
            active.setdefault(topic, []).append((creator, count))
        cards = []
        for topic, group in sorted(active.items()):
            for creator, count in sorted(group, key=lambda g: (-g[1], g[0]))[:4]:
                cards.append(candidate(creator, topic, AS_OF, history, model, q))
        bundle = dict(asOf=AS_OF.isoformat(), metric='views', creators=cards, metrics=metrics, topics=sorted(active))
        dist = ROOT.parent / 'dist'
        dist.mkdir(exist_ok=True)
        (dist / 'model.js').write_text('window.MODEL = ' + json.dumps(bundle, separators=(',', ':')) + ';\n')
        print('Published', len(cards), 'creators across', len(active), 'topics')
    print(json.dumps({k: v for k, v in metrics.items() if k != 'diagnostics'}, indent=2))


def replay(rows, model, q):
    """Weekly 3-way replay: Trained planner vs Most-followed vs Recent-average on identical rules."""
    subs = pd.read_csv(ROOT / 'subscribers.csv').set_index('creator').subscribers.to_dict()
    budget = 1000000
    results = []
    for k in range(6):
        day = TEST + timedelta(days=7 * k)
        stop = day + timedelta(days=7)
        hist = snapshot(rows, day)
        cards = [candidate(c, hist.channel_topics[c].most_common(1)[0][0], day, hist, model, q)
                 for c in sorted(subs) if len(hist.channel[c]) >= 3]
        selected = choose(cards, budget)

        follower = set()
        left = budget
        for card in sorted(cards, key=lambda c: (-subs[c['id']], c['id'])):
            if card['price'] <= left:
                follower.add(card['id'])
                left -= card['price']

        recent_cards = [{**c, 'value': max(1, round(c['recent']))} for c in cards]
        recent_knap = choose(recent_cards, budget)

        recent_adj_cards = [{
            **c,
            'value': round(c['recent'] * (1 + .20 * max(-.5, min(.5, c['trend'])))
                           * {'steady': 1, 'volatile': .8, 'thin': .7}[c['risk']])
        } for c in cards]
        recent_adj = choose(recent_adj_cards, budget)

        # We cannot identify unlisted uploads. Value the first *observed trending* video in the week, zero for none.
        target = {}
        for p in rows:
            if day <= p.published < stop:
                target.setdefault(p.creator, p.views)

        def outcome(s):
            return dict(
                picks=sorted(s),
                spend=sum(c['price'] for c in cards if c['id'] in s),
                views=sum(target.get(c, 0) for c in s),
            )

        results.append(dict(
            start=day.isoformat(), eligible=len(cards),
            model=outcome(selected),
            followers=outcome(follower),
            recent=outcome(recent_knap),
            recentAdjusted=outcome(recent_adj),
        ))
    (ROOT / 'replay.json').write_text(json.dumps(results, indent=2) + '\n')
    return dict(
        weeks=len(results), budget=budget, matched=len(subs),
        modelViews=sum(r['model']['views'] for r in results),
        followerViews=sum(r['followers']['views'] for r in results),
        recentViews=sum(r['recent']['views'] for r in results),
        recentAdjustedViews=sum(r['recentAdjusted']['views'] for r in results),
        modelSpend=sum(r['model']['spend'] for r in results),
        followerSpend=sum(r['followers']['spend'] for r in results),
        recentSpend=sum(r['recent']['spend'] for r in results),
        recentAdjustedSpend=sum(r['recentAdjusted']['spend'] for r in results),
        modelWinsVsFollowers=sum(r['model']['views'] > r['followers']['views'] for r in results),
        modelWinsVsRecent=sum(r['model']['views'] > r['recent']['views'] for r in results),
        recentWinsVsModel=sum(r['recent']['views'] > r['model']['views'] for r in results),
        tiesVsRecent=sum(r['model']['views'] == r['recent']['views'] for r in results),
        modelWins=sum(r['model']['views'] > r['followers']['views'] for r in results),
    )


def broader_replay(rows, model):
    """6-week replay across ALL active creators (>=3 prior posts, active in last 45d) at 3 budgets."""
    out = {}
    for budget in [600000, 1000000, 2000000]:
        mv = rv_raw = rv_adj = ms = rs_raw = rs_adj = 0
        m_wins_raw = m_wins_adj = 0
        pool_sizes = []
        for k in range(6):
            day = TEST + timedelta(days=7 * k)
            stop = day + timedelta(days=7)
            h = snapshot(rows, day)
            eligible_c = [c for c, hr in h.channel.items() if len(hr) >= 3 and (day - hr[-1].observed).days <= 45]
            pool_sizes.append(len(eligible_c))
            feats = [h.features(c, h.channel_topics[c].most_common(1)[0][0], day) for c in eligible_c]
            preds = model.predict(transformed(feats))
            cards_mod, cards_rec_raw, cards_rec_adj = [], [], []
            for c, f, pred in zip(eligible_c, feats, preds):
                risk = h.risk(c)
                trend = f[8]
                mult = (1 + .20 * max(-.5, min(.5, trend))) * {'steady': 1, 'volatile': .8, 'thin': .7}[risk]
                price = h.quote(c)
                cards_mod.append(dict(id=c, price=price, value=round(pred * mult)))
                cards_rec_raw.append(dict(id=c, price=price, value=round(f[1])))
                cards_rec_adj.append(dict(id=c, price=price, value=round(f[1] * mult)))
            target = {}
            for p in rows:
                if day <= p.published < stop:
                    target.setdefault(p.creator, p.views)
            pm = choose(cards_mod, budget)
            pr = choose(cards_rec_raw, budget)
            pa = choose(cards_rec_adj, budget)
            vm = sum(target.get(c, 0) for c in pm)
            vr = sum(target.get(c, 0) for c in pr)
            va = sum(target.get(c, 0) for c in pa)
            mv += vm
            rv_raw += vr
            rv_adj += va
            ms += sum(c['price'] for c in cards_mod if c['id'] in pm)
            rs_raw += sum(c['price'] for c in cards_rec_raw if c['id'] in pr)
            rs_adj += sum(c['price'] for c in cards_rec_adj if c['id'] in pa)
            m_wins_raw += int(vm > vr)
            m_wins_adj += int(vm > va)
        out[str(budget)] = dict(
            avgEligible=round(sum(pool_sizes) / len(pool_sizes)),
            modelViews=mv, modelSpend=ms,
            recentViews=rv_raw, recentSpend=rs_raw,
            recentAdjustedViews=rv_adj, recentAdjustedSpend=rs_adj,
            modelWinsVsRecent=m_wins_raw,
            modelWinsVsRecentAdjusted=m_wins_adj,
        )
    return out


if __name__ == '__main__':
    main()
