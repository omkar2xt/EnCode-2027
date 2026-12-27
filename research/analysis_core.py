"""Point-in-time feature extraction and scenario valuation."""
from collections import Counter, defaultdict, deque
from datetime import timedelta
import math
import numpy as np

TOPICS = ['Animals','Automotive','Beauty & style','Comedy','Community','Education','Entertainment',
          'Film','Fitness','Food','Gaming','How-to','Lifestyle','Music','News','Sport','Technology','Travel']
FEATURES = ['previous_posts', 'recent_mean', 'recent_median', 'recent_q75', 'last_views',
            'topic_median', 'prior_topic_posts', 'weekday', 'topic_momentum'] + TOPICS

class History:
    def __init__(self):
        self.channel = defaultdict(list)
        self.channel_topics = defaultdict(Counter)
        self.by_topic = defaultdict(lambda:deque(maxlen=125))
        self.counts = defaultdict(Counter)
        self.all = deque(maxlen=500)
    def add(self, item):
        self.channel[item.creator].append(item)
        self.channel_topics[item.creator][item.topic] += 1
        self.by_topic[item.topic].append(item.views)
        self.counts[item.topic][item.observed] += 1
        self.all.append(item.views)
    def trend(self, topic, day):
        observations = self.counts[topic]
        recent = sum(observations[day-timedelta(days=i)] for i in range(1,29))
        older = sum(observations[day-timedelta(days=i)] for i in range(29,57))
        return (recent+5)/(older+5)-1
    def features(self, creator, topic, day):
        past = self.channel[creator]
        fallback = list(self.by_topic[topic]) or list(self.all) or [100000]
        topic_median = int(np.median(fallback))
        window = [p.views for p in past[-5:]]
        recent = window or [topic_median]
        return [len(past),np.mean(recent),np.median(recent),np.quantile(recent,.75),recent[-1],
                topic_median,self.channel_topics[creator][topic],day.weekday(),self.trend(topic,day)] + [int(t==topic) for t in TOPICS]
    def risk(self, creator):
        values = [p.views for p in self.channel[creator][-10:]]
        if len(values)<6:
            return 'thin'
        q25,q75=np.quantile(values,[.25,.75])
        return 'volatile' if (1+q75)/(1+q25)>3 else 'steady'
    def quote(self, creator):
        """Stable simulated fee in ₹10k increments from the anonymous ID."""
        return 10000*(12+(int(creator[1:])*17)%23)

def transformed(rows):
    out=np.asarray(rows,dtype=float).copy()
    out[:,:7]=np.log1p(out[:,:7])
    return out

def candidate(creator,topic,day,history,point,q):
    raw = history.features(creator,topic,day)
    center = max(1,round(point.predict(transformed([raw]))[0]))
    log_center = math.log1p(center)
    risk = history.risk(creator)
    trend = raw[8]
    utility = center*(1+.20*max(-.5,min(.5,trend)))*{'steady':1,'volatile':.8,'thin':.7}[risk]
    return dict(id=creator,topic=topic,price=history.quote(creator),median=center,
                low=max(0,round(math.expm1(log_center-q))),high=round(math.expm1(log_center+q)),
                recent=round(raw[1]),trend=round(trend,4),risk=risk,historyCount=raw[0],
                topicCount=raw[6],value=round(utility))

def choose(candidates,budget):
    """Maximum total utility with 0/1 posts and simulated fees in ₹10,000 units."""
    cap=budget//10000
    table=[(0,[]) for _ in range(cap+1)]
    for c in sorted(candidates,key=lambda x:x['id']):
        fee=c['price']//10000
        for b in range(cap,fee-1,-1):
            alt,keys=table[b-fee]
            if alt+c['value']>table[b][0]:
                table[b]=(alt+c['value'],keys+[c['id']])
    return set(table[-1][1])

def snapshot(rows,day):
    hist=History()
    for post in rows:
        if post.observed<day:
            hist.add(post)
    return hist
