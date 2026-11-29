import json
import threading
import unittest
import urllib.request
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path

import server


class ServerTests(unittest.TestCase):
    def setUp(self):
        self.orig_data_file = server.DATA_FILE
        self.temp_data = Path(server.BASE_DIR) / "_test_attendance_data.json"
        if self.temp_data.exists():
            self.temp_data.unlink()
        server.DATA_FILE = self.temp_data

        handler = partial(server.PresenceHandler, directory=str(server.BASE_DIR))
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        server.DATA_FILE = self.orig_data_file
        if self.temp_data.exists():
            self.temp_data.unlink()

    def test_static_files_served(self):
        for path in ["/", "/styles.css", "/app.js", "/parser.js"]:
            with urllib.request.urlopen(f"http://127.0.0.1:{self.port}{path}") as resp:
                self.assertEqual(resp.status, 200)
                body = resp.read().decode("utf-8")
                self.assertTrue(len(body) > 100)

    def test_state_roundtrip(self):
        with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/api/state") as resp:
            self.assertEqual(resp.status, 200)
            self.assertEqual(json.loads(resp.read().decode("utf-8")), {})

        payload = {
            "settings": {"globalAim": 75, "alertThreshold": 75},
            "subjects": [{"id": "s1", "name": "DBMS", "attended": 3, "total": 4}],
            "history": [],
        }
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/api/state",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req) as resp:
            self.assertEqual(resp.status, 200)
            self.assertEqual(json.loads(resp.read().decode("utf-8")), {"ok": True})

        with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/api/state") as resp:
            self.assertEqual(json.loads(resp.read().decode("utf-8")), payload)


if __name__ == "__main__":
    unittest.main()
