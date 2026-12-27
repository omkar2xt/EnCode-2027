"""Build the anonymous cohort from DataSnaek's original CC0 India download."""
import argparse
import csv
import hashlib
import io
import re
import urllib.request
import zipfile
from datetime import date, datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
URL = 'https://www.kaggle.com/api/v1/datasets/download/datasnaek/youtube-new/INvideos.csv'
CATEGORIES = {
    1: "Film", 2: "Automotive", 10: "Music", 15: "Animals", 17: "Sport",
    19: "Travel", 20: "Gaming", 22: "Lifestyle", 23: "Comedy",
    24: "Entertainment", 25: "News", 26: "How-to", 27: "Education",
    28: "Technology", 29: "Community", 30: "Film", 43: "Entertainment",
}
RULES = {
    "Beauty & style": r"\b(makeup|skin ?care|hairstyle|lipstick|sunscreen|beauty|foundation routine|hair care|facial)\b",
    "Food": r"\b(recipe|cooking|biryani|chutney|samosa|dosa|homemade|chef|kitchen)\b",
    "Fitness": r"\b(workout|weight loss|yoga|fitness|exercise)\b",
}
def classify(category, title):
    base = CATEGORIES.get(int(category), 'Other')
    if base in {'Lifestyle', 'Education', 'How-to', 'Travel'}:
        for name, expr in RULES.items():
            if re.search(expr, title, re.I):
                return name
    return base

def digest(text):
    return hashlib.sha256(text.encode('utf-8')).hexdigest()

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', nargs='?', type=Path, help='Downloaded original INvideos.csv ZIP')
    args = parser.parse_args()
    data = args.source.read_bytes() if args.source else urllib.request.urlopen(URL, timeout=90).read()
    seen = {}
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        with archive.open('INvideos.csv') as member:
            for row in csv.DictReader(io.TextIOWrapper(member, encoding='utf-8-sig', newline='')):
                vid = row['video_id']
                if not re.fullmatch('[A-Za-z0-9_-]{11}', vid) or vid in seen:
                    continue
                day = date.fromisoformat(row['publish_time'][:10])
                obs = datetime.strptime(row['trending_date'], '%y.%d.%m').date()
                if (obs-day).days != 2:
                    continue
                seen[vid] = (day, obs, row['channel_title'].strip().casefold(),
                             classify(row['category_id'],row['title']), int(row['views']))
    channels = sorted({v[2] for v in seen.values()}, key=digest)
    names = {name:f'C{i:04d}' for i,name in enumerate(channels,1)}
    with (HERE/'posts.csv').open('w', newline='', encoding='utf-8') as out:
        w=csv.writer(out)
        w.writerow(['post','published','observed','creator','topic','views'])
        for vid, (day,obs,name,topic,views) in sorted(seen.items(),key=lambda k:(k[1][0],digest(k[0]))):
            w.writerow(['P'+digest(vid)[:14],day,obs,names[name],topic,views])
    print(f'{len(seen):,} unique posts across {len(channels):,} accounts')
    return names

if __name__=='__main__':
    main()
