"""Build the pgfplots data files of the report from committed run evidence.

Inputs (report/data/raw/ and ../reports/):
  stream_k8s.jsonl                 per-batch status lines of the Kubernetes stream pod (2026-12-07)
  scores.tsv                       label, attack_cat, score of lake.silver.events after that run
  compose_checkpoint_offsets.txt   Spark checkpoint offsets of the Docker Compose run (2026-10-25)
  ../reports/evaluation.json       held-out evaluation of the serving forest
Run from report/: python3 scripts/make_data.py
"""

import json
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data" / "raw"
OUT = ROOT / "data"


def write(name, header, rows):
    with open(OUT / name, "w") as f:
        f.write(header + "\n")
        for r in rows:
            f.write(" ".join(str(x) for x in r) + "\n")


# Kubernetes run: one line per micro-batch.
batches = [json.loads(l) for l in open(RAW / "stream_k8s.jsonl")]
batches = [b for b in batches if b["received"] > 0]
t0 = datetime.fromisoformat(batches[0]["generated_at"])
rows = []
for b in batches:
    t = (datetime.fromisoformat(b["generated_at"]) - t0).total_seconds()
    rows.append((b["micro_batch_id"], round(t, 2), b["received"], b["silver_total"], b["elapsed_seconds"]))
write("k8s_batches.dat", "batch t received silver elapsed", rows)
el = sorted(b["elapsed_seconds"] for b in batches)
n = len(el)
print("k8s batches", n, "records", sum(b["received"] for b in batches),
      "elapsed min/median/max", el[0], el[n // 2] if n % 2 else (el[n // 2 - 1] + el[n // 2]) / 2, el[-1],
      "span s", rows[-1][1])

# Docker Compose run: Kafka end offsets per batch from the checkpoint.
rows = []
first = None
for line in open(RAW / "compose_checkpoint_offsets.txt"):
    line = line.strip()
    if not line:
        continue
    bid, rest = line.split(" ", 1)
    meta, offs = rest.split("} {", 1)
    meta = json.loads(meta + "}")
    offs = json.loads("{" + offs)["cyberwatch.flows"]
    ts = meta["batchTimestampMs"] / 1000
    first = first or ts
    rows.append((int(bid), round((ts - first) / 60, 3), sum(offs.values())))
write("compose_offsets.dat", "batch tmin kafka", rows)
print("compose batches", len(rows) - 1, "final kafka", rows[-1][2])

# Scores of the streamed silver table.
data = []
with open(RAW / "scores.tsv") as f:
    next(f)
    for line in f:
        label, cat, score = line.rstrip("\n").split("\t")
        data.append((int(label), cat, float(score)))
P = sum(1 for d in data if d[0] == 1)
N = len(data) - P

# ROC and PR curves (step through thresholds in descending score order).
data.sort(key=lambda d: -d[2])
tp = fp = 0
roc, pr = [(0.0, 0.0)], []
auc = 0.0
prev_fpr = prev_tpr = 0.0
i = 0
ap = 0.0
prev_rec = 0.0
while i < len(data):
    s = data[i][2]
    while i < len(data) and data[i][2] == s:
        if data[i][0]:
            tp += 1
        else:
            fp += 1
        i += 1
    tpr, fpr = tp / P, fp / N
    auc += (fpr - prev_fpr) * (tpr + prev_tpr) / 2
    prec = tp / (tp + fp)
    ap += (tpr - prev_rec) * prec
    prev_rec = tpr
    prev_fpr, prev_tpr = fpr, tpr
    roc.append((fpr, tpr))
    pr.append((tpr, prec))


def thin(points, step=0.002):
    out, last = [], None
    for p in points:
        if last is None or abs(p[0] - last[0]) + abs(p[1] - last[1]) >= step:
            out.append(p)
            last = p
    if out[-1] != points[-1]:
        out.append(points[-1])
    return [(round(a, 5), round(b, 5)) for a, b in out]


write("roc.dat", "fpr tpr", thin(roc))
write("pr.dat", "recall precision", thin(pr))
print("ROC AUC", round(auc, 6), "AP", round(ap, 6), "P", P, "N", N)

# Operating point at 0.5.
tp = sum(1 for d in data if d[0] == 1 and d[2] >= 0.5)
fp = sum(1 for d in data if d[0] == 0 and d[2] >= 0.5)
print("at 0.5: tp", tp, "fp", fp, "fpr", fp / N, "tpr", tp / P)

# Score histogram by class (20 bins), as a share of each class.
bins = 20
hist = {0: [0] * bins, 1: [0] * bins}
for label, _, s in data:
    hist[label][min(int(s * bins), bins - 1)] += 1
write("score_hist.dat", "lo normal attack",
      [(round(k / bins, 3), round(100 * hist[0][k] / N, 3), round(100 * hist[1][k] / P, 3)) for k in range(bins)])

# Detection rate per attack category at the 0.5 threshold.
cats = {}
for label, cat, s in data:
    c = cats.setdefault(cat, [0, 0])
    c[0] += 1
    c[1] += s >= 0.5
order = sorted((c for c in cats if c != "Normal"), key=lambda c: cats[c][1] / cats[c][0])
write("category.dat", "cat n flagged rate",
      [(c, cats[c][0], cats[c][1], round(100 * cats[c][1] / cats[c][0], 2)) for c in order])
for c in order + ["Normal"]:
    print(c, cats[c][0], cats[c][1], round(100 * cats[c][1] / cats[c][0], 2))

# Feature importance of the serving forest.
ev = json.load(open(ROOT.parent / "reports" / "evaluation.json"))
imp = ev["feature_importance"][:10][::-1]
write("importance.dat", "feature importance",
      [(f["feature"].replace("_", "\\_").replace("=", "{=}"), round(100 * f["importance"], 2)) for f in imp])
