"""Serve Stacklab locally with the browser isolation headers required for live stdin."""

from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class AppHandler(SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        super().end_headers()


if __name__ == "__main__":
    directory = Path(__file__).resolve().parent / "dist"
    with ThreadingHTTPServer(("127.0.0.1", 8000), partial(AppHandler, directory=directory)) as server:
        print("Stacklab is available at http://127.0.0.1:8000", flush=True)
        server.serve_forever()
