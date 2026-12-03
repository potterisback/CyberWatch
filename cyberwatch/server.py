"""Dashboard server with an intentionally small, read-only HTTP surface."""

import json
import mimetypes
import os
import threading
import time
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from .schema import utcnow
from .storage import Store

WEB = Path(__file__).parent / "web"
# Saved run evidence shown on the dashboard. Fixed names: no path comes from a request.
EVIDENCE = {
    "spark_evaluation": "spark_evaluation.json",
    "stream_latest": "stream_latest.json",
    "kafka_integration": "kafka_integration.json",
    "spark_integration": "spark_integration.json",
    "local_benchmark": "local_benchmark.json",
    "application_validation": "application_validation.json",
    "spark_real_sample": "spark_real_sample.json",
}


class Live:
    """Keeps the latest snapshot in memory so HTTP requests never wait on queries.

    A pulse thread polls cheap counters (and Kafka end offsets, when configured)
    every second. The full snapshot is recomputed only when the counters change,
    or every `full_every` seconds as a fallback. The browser gets cached JSON at once.
    """

    def __init__(self, store, kafka=None, topic="cyberwatch.flows", interval=1.0, full_every=15.0):
        self.store, self.kafka, self.topic = store, kafka, topic
        self.interval, self.full_every = interval, full_every
        self.lock = threading.Lock()
        self.snapshot, self.version, self.key, self.full_at = None, 0, None, 0.0
        self.pulse, self.error = {}, None
        self.history = deque(maxlen=180)  # (time, produced, consumed, bronze, silver)
        self.consumer = None
        self.filtered = {}  # proto -> (time, snapshot)
        self.wake = threading.Event()

    def start(self):
        threading.Thread(target=self.loop, name="live-pulse", daemon=True).start()
        return self

    def kafka_offsets(self):
        if not self.kafka:
            return None
        try:
            if self.consumer is None:
                from kafka import KafkaConsumer

                self.consumer = KafkaConsumer(
                    bootstrap_servers=self.kafka,
                    client_id="cyberwatch-dashboard",
                    enable_auto_commit=False,
                    request_timeout_ms=5000,
                    api_version_auto_timeout_ms=5000,
                )
            from kafka import TopicPartition

            parts = self.consumer.partitions_for_topic(self.topic) or set()
            ends = self.consumer.end_offsets([TopicPartition(self.topic, p) for p in parts])
            return {str(tp.partition): n for tp, n in ends.items()}
        except Exception:  # Kafka is optional; the dashboard keeps working without it.
            self.consumer = None
            return None

    def tick(self):
        started = time.perf_counter()
        pulse = self.store.pulse()
        pulse["pulse_ms"] = round((time.perf_counter() - started) * 1000, 1)
        ends = self.kafka_offsets()
        positions = pulse.get("positions")
        if ends is not None:
            produced = sum(ends.values())
            consumed = sum(int(positions.get(p, -1)) + 1 for p in ends) if positions else 0
            pulse.update(kafka_produced=produced, kafka_consumed=consumed,
                         kafka_lag=max(0, produced - consumed), kafka_partitions=len(ends))
        pulse["at"] = utcnow()
        key = (pulse["silver"], pulse["bronze"], pulse["rejected"], pulse["last_ingested"])
        now = time.time()
        if key != self.key or self.snapshot is None or now - self.full_at > self.full_every:
            snapshot = self.store.dashboard()
            with self.lock:
                self.snapshot, self.key, self.full_at = snapshot, key, now
                self.version += 1
                self.filtered.clear()
        with self.lock:
            self.pulse, self.error = pulse, None
            self.history.append((now, pulse.get("kafka_produced"), pulse.get("kafka_consumed"), pulse["bronze"], pulse["silver"]))

    def loop(self):
        while True:
            began = time.time()
            try:
                self.tick()
            except Exception as exc:
                with self.lock:
                    self.error = str(exc)[:300]
            self.wake.wait(max(0.05, self.interval - (time.time() - began)))
            self.wake.clear()

    def live(self):
        with self.lock:
            return dict(self.pulse, version=self.version, error=self.error,
                        history=[dict(t=round(t, 2), produced=p, consumed=c, bronze=b, silver=s)
                                 for t, p, c, b, s in self.history],
                        kafka_configured=bool(self.kafka))

    def dashboard(self, proto=None):
        if proto:  # Filtered views are computed on demand and cached for 3 s.
            hit = self.filtered.get(proto)
            if hit and time.time() - hit[0] < 3:
                return hit[1]
            data = dict(self.store.dashboard(proto=proto), version=self.version)
            self.filtered[proto] = (time.time(), data)
            return data
        with self.lock:
            snapshot, version, error = self.snapshot, self.version, self.error
        if snapshot is None:
            if error:
                raise RuntimeError(error)
            snapshot = self.store.dashboard()
        return dict(snapshot, version=version)


def read_json(path):
    path = Path(path)
    try:
        return json.loads(path.read_text(encoding="utf-8")) if path.exists() else None
    except (OSError, ValueError):
        return None


def handler(
    store,
    metrics_path="reports/evaluation.json",
    reports_dir="reports",
    provenance_path="data/raw/provenance.json",
    live=None,
):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            url = urlsplit(self.path)
            try:
                if url.path == "/api/health":
                    return self.reply(200, {"status": "ok"})
                if url.path == "/api/dashboard":
                    proto = parse_qs(url.query).get("proto", [None])[0]
                    source = live or store
                    return self.reply(200, source.dashboard(proto=proto))
                if url.path == "/api/live":
                    if live is None:
                        return self.reply(404, {"error": "Live cache disabled"})
                    return self.reply(200, live.live())
                if url.path == "/api/model":
                    path = Path(metrics_path)
                    return self.reply(
                        200,
                        json.loads(path.read_text())
                        if path.exists()
                        else {"available": False},
                    )
                if url.path == "/api/evidence":
                    evidence = {
                        key: read_json(Path(reports_dir) / name)
                        for key, name in EVIDENCE.items()
                    }
                    evidence["provenance"] = read_json(provenance_path)
                    return self.reply(200, evidence)
                files = {
                    "/": "index.html",
                    "/app.js": "app.js",
                    "/style.css": "style.css",
                }
                if url.path not in files:
                    return self.reply(404, {"error": "Not found"})
                file = WEB / files[url.path]
                content_type = (
                    mimetypes.guess_type(file.name)[0] or "application/octet-stream"
                )
                self.send_response(200)
                self.send_header("Content-Type", content_type + "; charset=utf-8")
                self.security_headers()
                self.end_headers()
                self.wfile.write(file.read_bytes())
            except ValueError as exc:
                self.reply(400, {"error": str(exc)})
            except Exception as exc:
                self.reply(
                    503, {"error": "Backend unavailable", "detail": str(exc)[:300]}
                )

        def security_headers(self):
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header(
                "Content-Security-Policy",
                "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'",
            )

        def reply(self, status, data):
            body = json.dumps(data, default=str, allow_nan=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.security_headers()
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, fmt, *args):
            pass

    return Handler


def serve(
    db="var/cyberwatch.db",
    host="127.0.0.1",
    port=8000,
    backend="sqlite",
    trino_url="http://localhost:8080",
    kafka=None,
):
    if backend == "trino":
        from .trino_client import TrinoStore

        store = TrinoStore(trino_url)
    else:
        store = Store(db)
    # In Docker / Kubernetes the app environment already names the broker.
    if kafka is None and backend == "trino":
        kafka = os.getenv("KAFKA_BOOTSTRAP_SERVERS")
    live = Live(store, kafka=kafka or None).start()
    server = ThreadingHTTPServer((host, port), handler(store, live=live))
    print(
        f"CyberWatch dashboard: http://{host}:{server.server_port} ({backend})",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nDashboard stopped.")
    finally:
        server.server_close()
