"""Small read-only client for the Trino HTTP statement API."""

import json
from concurrent.futures import ThreadPoolExecutor
from time import perf_counter
from urllib.request import Request, urlopen
from urllib.parse import urlsplit

from .schema import utcnow
from .storage import (
    CATEGORY_COLUMNS,
    INGEST_BUCKETS,
    OUTCOMES,
    RECORD_COLUMNS,
    SAMPLE_COLUMNS,
    SAMPLE_LIMIT,
    SCORE_BINS,
)


class TrinoStore:
    def __init__(self, url="http://localhost:8080"):
        self.url = url.rstrip("/")

    def query(self, sql):
        request = Request(
            self.url + "/v1/statement",
            data=sql.encode(),
            headers={
                "X-Trino-User": "cyberwatch",
                "X-Trino-Source": "cyberwatch-dashboard",
            },
        )
        rows, names = [], []
        for _ in range(300):
            with urlopen(request, timeout=30) as response:
                page = json.load(response)
            if "error" in page:
                raise RuntimeError(page["error"]["message"])
            if "columns" in page:
                names = [col["name"] for col in page["columns"]]
            rows.extend(dict(zip(names, values)) for values in page.get("data", []))
            if not page.get("nextUri"):
                return rows
            if urlsplit(page["nextUri"]).netloc != urlsplit(self.url).netloc:
                raise RuntimeError("Unexpected Trino pagination host")
            request = Request(page["nextUri"], headers={"X-Trino-User": "cyberwatch"})
        raise TimeoutError("Trino query exceeded pagination limit")

    def pulse(self):
        """Cheap change detector (two small queries), polled every second."""
        with ThreadPoolExecutor(max_workers=2) as pool:
            counts = pool.submit(
                self.query,
                "SELECT (SELECT count(*) FROM lake.silver.events) silver, "
                "(SELECT to_iso8601(max(ingested_at)) FROM lake.silver.events) last_ingested, "
                "(SELECT count(*) FROM lake.bronze.events) bronze, "
                "(SELECT count(*) FROM lake.quarantine.events) rejected",
            )
            # Spark logs its Kafka position per micro-batch (jobs/spark_job.py).
            progress = pool.submit(
                self.query,
                "SELECT kafka_offsets FROM lake.gold.stream_progress ORDER BY batch_id DESC LIMIT 5",
            )
            result = counts.result()[0]
            try:
                batches = progress.result()
            except RuntimeError:  # Table appears after the first micro-batch.
                batches = []
        positions = {}
        for row in batches:
            for part, offset in json.loads(row["kafka_offsets"] or "{}").items():
                positions[part] = max(positions.get(part, -1), int(offset))
        if not positions:  # Older stream job: fall back to offsets stored in bronze.
            positions = {
                str(r["p"]): r["o"]
                for r in self.query(
                    "SELECT kafka_partition p, max(kafka_offset) o FROM lake.bronze.events GROUP BY 1"
                )
            }
        result["positions"] = positions
        return result

    def dashboard(self, proto=None, limit=100):
        # Validate the one selectable dimension before inserting it in static SQL.
        if proto and (
            len(proto) > 20 or not all(c.isalnum() or c in "_-" for c in proto)
        ):
            raise ValueError("Invalid protocol")
        started = perf_counter()
        where = f" WHERE proto='{proto}'" if proto else ""
        limit = min(int(limit), 500)
        silver = "FROM lake.silver.events" + where
        records = RECORD_COLUMNS.replace(
            "event_time,ingested_at",
            "to_iso8601(event_time) event_time,to_iso8601(ingested_at) ingested_at",
        )
        queries = dict(
            summary="SELECT count(*) total_events, coalesce(sum(predicted_label),0) alert_count, "
            "coalesce(sum(CASE WHEN is_synthetic THEN 1 ELSE 0 END),0) synthetic_count, "
            "coalesce(sum(CASE WHEN time_is_simulated THEN 1 ELSE 0 END),0) simulated_time_count, "
            "coalesce(sum(sbytes+dbytes),0) total_bytes, count(DISTINCT proto) protocol_count, "
            "to_iso8601(max(ingested_at)) last_ingested, to_iso8601(min(event_time)) first_event, "
            "to_iso8601(max(event_time)) last_event " + silver,
            rejected="SELECT count(*) n FROM lake.quarantine.events",
            bronze="SELECT count(*) n FROM lake.bronze.events",
            timeline="SELECT minute, sum(events) events, sum(alerts) alerts FROM lake.gold.minute_stats"
            + where
            + " GROUP BY minute ORDER BY minute DESC LIMIT 120",
            protocols="SELECT proto, events, alerts FROM lake.gold.protocol_stats"
            + where
            + " ORDER BY events DESC",
            alerts=f"SELECT {records} FROM lake.gold.alerts"
            + where
            + f" ORDER BY event_time DESC LIMIT {limit}",
            engines="SELECT DISTINCT engine " + silver,
            outcomes=f"SELECT {OUTCOMES} " + silver,
            categories=f"SELECT {CATEGORY_COLUMNS} {silver} GROUP BY 1 ORDER BY events DESC",
            score_hist=f"SELECT least(CAST(floor(score*{SCORE_BINS}) AS integer),{SCORE_BINS - 1}) bin, "
            f"label, count(*) n {silver} GROUP BY 1, 2",
            services="SELECT service name, count(*) events, sum(predicted_label) alerts "
            + silver
            + " GROUP BY 1 ORDER BY events DESC",
            states="SELECT coalesce(state,'-') name, count(*) events, sum(predicted_label) alerts "
            + silver
            + " GROUP BY 1 ORDER BY events DESC",
            # One Spark micro-batch shares one ingested_at value, so this is the commit log.
            ingest=f"SELECT to_iso8601(ingested_at) t, count(*) events, sum(predicted_label) alerts, "
            f"{OUTCOMES} {silver} GROUP BY ingested_at ORDER BY ingested_at DESC LIMIT {INGEST_BUCKETS}",
            recent=f"SELECT {records} {silver} ORDER BY ingested_at DESC, event_time DESC LIMIT {limit}",
            sample=f"SELECT {SAMPLE_COLUMNS} {silver} "
            + ("AND" if where else "WHERE")
            + f" ingested_at = (SELECT max(ingested_at) FROM lake.silver.events) LIMIT {SAMPLE_LIMIT}",
        )
        with ThreadPoolExecutor(max_workers=6) as pool:
            futures = {name: pool.submit(self.query, sql) for name, sql in queries.items()}
            result = {name: future.result() for name, future in futures.items()}
        summary = result["summary"][0]
        summary["rejected_count"] = result["rejected"][0]["n"]
        summary["bronze_count"] = result["bronze"][0]["n"]
        summary["alert_rate"] = summary["alert_count"] / max(summary["total_events"], 1)
        return dict(
            summary=summary,
            timeline=result["timeline"][::-1],
            protocols=result["protocols"],
            alerts=result["alerts"],
            engines=[r["engine"] for r in result["engines"]],
            analytics=dict(
                outcomes=result["outcomes"][0],
                categories=result["categories"],
                score_hist=result["score_hist"],
                services=result["services"],
                states=result["states"],
                ingest=result["ingest"][::-1],
                recent=result["recent"],
                sample=result["sample"],
                score_bins=SCORE_BINS,
                ingest_granularity="micro-batch",
            ),
            backend="trino",
            mode="Kafka / Spark / Iceberg",
            query_ms=round((perf_counter() - started) * 1000, 1),
            generated_at=utcnow(),
        )
