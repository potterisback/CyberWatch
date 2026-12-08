# CyberWatch

**Real-Time Network Intrusion Detection and Security Analytics**  
HUST 

Big Data Storage and Processing 

CyberWatch replays historical network-flow records, validates and scores them,
stores an auditable bronze/silver/gold history, and presents security indicators
in an interactive dashboard. It includes an actual Kafka → Spark Structured
Streaming → Iceberg → Trino implementation and a lightweight offline reference.

## Start here

**Windows / GitHub instructions in French:** [DEMARRER_ET_GITHUB_FR.md](docs/DEMARRER_ET_GITHUB_FR.md).

### 1. Offline demonstration — no Docker, no packages

Install **Python 3.10–3.12**, open a terminal in this folder, then run:

```bash
python run.py demo
```

Open **http://localhost:8000**. On macOS/Linux, use `python3` if necessary.
Stop with **Ctrl+C**. This mode generates 2,500 **synthetic** records and uses
transparent rules with SQLite. It does **not** pretend to run the distributed
engines. Its synthetic alerts are illustrative, not a detection benchmark.

### 2. Real data and the included trained model

```bash
python run.py download --mirror
python run.py ingest --file data/raw/test.csv --model artifacts/forest.json
python run.py serve
```

The public mirror is explicit and pinned by commit and SHA-256. The university
download currently redirects to a sign-in page. You can instead import official
CSV files manually; see [DATA.md](docs/DATA.md). The original 2.54-million-record
dataset is **not** bundled or automatically downloaded in full.

### 3. Full Big Data stack

Install Docker Desktop with Compose v2. Allow approximately **12 GB RAM** for
the services; **16 GB total system RAM or more** is a practical starting point.
Stop a locally running dashboard on port 8000 before starting Docker.

```bash
docker compose up -d --build
docker compose run --rm runner python run.py download --mirror
docker compose run --rm runner python run.py produce --bootstrap kafka:29092 --file data/raw/test.csv --rate 300
```

Open **http://localhost:8000**. Startup includes image and connector downloads;
the first build can take several minutes. The stream runs continuously. Gold
tables appear after the first successful micro-batch, so an initial “backend
unavailable” message before ingestion is expected. Check progress:

```bash
docker compose ps
docker compose logs --tail 80 stream
python scripts/query_trino.py
python scripts/stack_smoke.py
```

The smoke test adds 40 labeled synthetic diagnostic records; the dashboard
will report mixed data afterward. Do not treat these records as evaluation data.

Stop services, **keeping their persisted data**:

```bash
docker compose down
```

See [RUNBOOK.md](docs/RUNBOOK.md) for batch jobs, Spark ML, recovery and SQL.

### 4. Kubernetes (live demo)

Needs Docker Desktop with Kubernetes enabled (**kubeadm**) and 16 GB memory
(Settings → Resources).

**Set up**, once and again after code changes:

```bash
kubectl config use-context docker-desktop
docker build -f docker/Dockerfile -t cyberwatch-app:1.0 .
```

**Reset to an empty stack.** Do this before every presentation. Records that
were already ingested are deduplicated, so a second replay adds nothing new.

```bash
kubectl delete -k k8s --ignore-not-found     # deletes all stored data
kubectl apply -k k8s
kubectl -n cyberwatch wait --for=condition=Available deploy --all --timeout=15m
```

**Present.** Use three terminals and leave each command running.

```bash
# Terminal 1: dashboard at http://localhost:8000 (starts at 0)
kubectl -n cyberwatch port-forward svc/dashboard 8000:8000

# Terminal 2: Spark micro-batches, one every 10 s
kubectl -n cyberwatch logs -f deploy/stream | grep '^{'

# Terminal 3: start the traffic (download takes ~20 s, then 300 flows/s)
JOB=$(kubectl create -f k8s/jobs/replay.yaml -o name)
kubectl -n cyberwatch logs -f "$JOB" --pod-running-timeout=2m
```

1. `kubectl -n cyberwatch get pods`: each pipeline component runs as a pod.
2. Terminal 3: the replay acts as a network sensor, sending flow records to Kafka.
3. Terminal 2: Spark scores each flow with the random forest. `silver_total` rises.
4. Browser: the sticky status bar (records / 82,332, throughput, ETA, live
   precision and recall) and every section update every 6 s (3 s is selectable).
   Section 2 plots each Spark micro-batch commit. Section 7 lists the latest
   classified flows with their TP / FP / TN / FN outcome.
5. Fault tolerance, while data flows: `kubectl -n cyberwatch delete pod -l app=stream`.
   Kubernetes starts a new pod, which resumes from its checkpoint with no loss
   or double counting. Rerun the Terminal 2 command to follow the new pod.
6. Sections 3 to 5: the live confusion matrix and metrics converge on the saved
   held-out evaluation (precision 87%, recall 94%), with ROC/PR curves, a what-if
   threshold slider and detection rates per attack category. About 55% of the
   test split is attacks by design, which explains the high alert rate.

The full replay takes about 4.5 minutes. For about 14 minutes, change
`--rate 300` to `--rate 100` in `k8s/jobs/replay.yaml`. Don't run
`k8s/jobs/smoke.yaml` on the demo cluster: its 40 synthetic records make the
dashboard report mixed data.

Details: [Kubernetes deployment](docs/RUNBOOK.md#kubernetes-deployment).

## Demo the SQL

With the stack running and at least one micro-batch committed, open a Trino
prompt. Docker Compose:

```bash
docker compose exec trino trino --server localhost:8080 --catalog lake
```

Kubernetes:

```bash
kubectl -n cyberwatch exec -it deploy/trino -- trino --server localhost:8080 --catalog lake
```

Use the command for the stack you actually started. `docker compose ps` lists
Compose services; `kubectl -n cyberwatch get pods` lists Kubernetes pods. If
only Kubernetes is running, the Compose command reports
`service trino is not running`.

Paste these in order; they walk bronze → silver → gold → Iceberg metadata:

```sql
SHOW SCHEMAS;
SHOW TABLES IN gold;

SELECT (SELECT count(*) FROM lake.bronze.events) AS bronze,
       (SELECT count(*) FROM lake.silver.events) AS silver,
       (SELECT count(*) FROM lake.quarantine.events) AS rejected;

SELECT reason, count(*) AS rejected
FROM lake.quarantine.events GROUP BY reason;

SELECT proto, events, alerts,
       round(100.0 * alerts / NULLIF(events,0), 2) AS alert_percent
FROM lake.gold.protocol_stats ORDER BY events DESC;

SELECT minute, SUM(events) AS connections, SUM(alerts) AS suspicious
FROM lake.gold.minute_stats GROUP BY minute ORDER BY minute;

SELECT snapshot_id, committed_at, operation
FROM lake.silver."events$snapshots" ORDER BY committed_at DESC LIMIT 5;

SELECT count(*) AS files, SUM(record_count) AS rows
FROM lake.silver."events$files";
```

What each block shows:

- **Bronze** is raw; replaying the same CSV twice does not change **silver**,
  because writes are `MERGE ... ON event_id`.
- **Quarantine** holds rejected records with their reason; the 5% quality gate
  blocks publication if too many arrive.
- **Gold** marts are pre-aggregated, so the dashboard never scans raw events.
- Each `$snapshots` row is one Spark micro-batch commit; query an older version
  with `FOR VERSION AS OF <snapshot_id>`, and `$files` shows the Parquet layout
  behind the table.
- `label` and `attack_cat` stay in silver for evaluation only; the detector
  never reads them.

The same queries are in `sql/analytics.sql`, which the CLI can run from stdin:

```bash
docker compose exec -T trino trino --server localhost:8080 --catalog lake < sql/analytics.sql
```

Gold tables appear only after the first successful micro-batch (`silver_total`
in `docker compose logs stream`). Iceberg metadata tables need quoting:
`lake.silver."events$snapshots"`. The dashboard accepts no SQL; only these
fixed client queries run arbitrary statements.

## Architecture

```mermaid
flowchart TD
    A[Historical flow CSV] --> B[Kafka replay producer]
    B --> C[Spark Structured Streaming]
    C --> D[Bronze: original payload]
    D --> E[Validation and detection]
    E --> F[Silver: accepted scored flows]
    E --> Q[Quarantine: invalid records]
    F --> G[Gold: analytics marts]
    G --> H[Trino SQL]
    H --> I[Security dashboard]
```

Bronze, silver, quarantine and gold are real **Iceberg format v2 tables** backed
by S3-compatible RustFS storage. A persistent Iceberg REST/JDBC catalog is shared
by Spark and Trino. Spark batch and streaming jobs call the same transformations.

## References

- [UNSW-NB15 official dataset and required academic citations](https://research.unsw.edu.au/projects/unsw-nb15-dataset)
- [Apache Spark 3.5.7 Kafka integration](https://spark.apache.org/docs/3.5.7/structured-streaming-kafka-integration.html)
- [Apache Iceberg Spark quickstart](https://iceberg.apache.org/spark-quickstart/)
- [Trino Iceberg connector](https://trino.io/docs/current/connector/iceberg.html)
- [GitHub: adding locally hosted code](https://docs.github.com/en/migrations/importing-source-code/using-the-command-line-to-import-source-code/adding-locally-hosted-code-to-github)

Use the dataset for academic work under its authors' terms. This repository
contains project code and derived evaluation evidence, not a relicensed copy of
the full dataset. See [NOTICE.md](NOTICE.md).
