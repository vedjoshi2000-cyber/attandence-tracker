"""Lightweight local server for Presence Attendance Tracker.

Serves the static web app and syncs state to attendance_data.json on disk.
Zero external dependencies — uses Python standard library only.
"""

from __future__ import annotations

import argparse
import functools
import json
import threading
import webbrowser
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
DATA_FILE = BASE_DIR / "attendance_data.json"
DATA_LOCK = threading.Lock()


def read_data() -> dict:
    with DATA_LOCK:
        if not DATA_FILE.exists():
            return {}
        try:
            return json.loads(DATA_FILE.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return {}


def write_data(payload: dict) -> None:
    with DATA_LOCK:
        tmp = DATA_FILE.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
        tmp.replace(DATA_FILE)


class PresenceHandler(SimpleHTTPRequestHandler):
    def log_message(self, format: str, *args) -> None:
        # Keep console output clean
        return

    def _send_json(self, code: int, data: dict) -> None:
        body = json.dumps(data).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if self.path.split("?", 1)[0] == "/api/state":
            self._send_json(HTTPStatus.OK, read_data())
            return
        super().do_GET()

    def do_POST(self) -> None:
        if self.path.split("?", 1)[0] != "/api/state":
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
            return

        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > 2_000_000:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid payload size"})
            return

        try:
            raw = self.rfile.read(length)
            payload = json.loads(raw.decode("utf-8"))
            if not isinstance(payload, dict):
                raise ValueError("Expected JSON object")
        except (ValueError, UnicodeDecodeError) as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        write_data(payload)
        self._send_json(HTTPStatus.OK, {"ok": True})


def main() -> None:
    parser = argparse.ArgumentParser(description="Run Presence Attendance Tracker")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-open", action="store_true", help="Do not launch browser automatically")
    args = parser.parse_args()

    handler = functools.partial(PresenceHandler, directory=str(BASE_DIR))
    server = ThreadingHTTPServer((args.host, args.port), handler)
    url = f"http://{args.host}:{args.port}/"
    print(f"Presence running at {url} (Ctrl+C to stop)")

    if not args.no_open:
        threading.Timer(0.4, lambda: webbrowser.open(url)).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down...")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
