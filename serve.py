#!/usr/bin/env python3
"""Local server for Prompter Studio: static files plus two endpoints for TakesHelper.

    python3 serve.py 8765

GET  /api/takes/locate?folder=<take folder>&probe=<file>
     Finds the take folder Chrome just created (the browser only has a folder handle, not a path): the
     page writes the probe file into its recordings folder, which must be TakesHelper's takesRoot
     (~/Movies/Takes), and the take folder must exist in it. Answers {path, root, port, token} from ~/.config/takes/helper.json.
POST /api/takes/open-helper
     Opens ~/Applications/TakesHelper.app (in the background) when the page can't reach its socket.

Both only answer same-origin requests to localhost, so other web pages can't read the helper token.
"""
import http.server, json, os, subprocess, sys
from pathlib import Path
from urllib.parse import urlparse, parse_qs

ROOT = Path(__file__).resolve().parent
CONFIG = Path(os.environ.get("TAKES_CONFIG_DIR", "~/.config/takes")).expanduser() / "helper.json"
HELPER_APP = Path("~/Applications/TakesHelper.app").expanduser()


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, *a):
        pass

    def reply(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def local_same_origin(self):
        host = (self.headers.get("Host") or "").rsplit(":", 1)[0]
        site = self.headers.get("Sec-Fetch-Site")
        return host in ("localhost", "127.0.0.1") and site in (None, "same-origin")

    def do_GET(self):
        url = urlparse(self.path)
        if url.path != "/api/takes/locate":
            return super().do_GET()
        if not self.local_same_origin():
            return self.reply(403, {"error": "forbidden"})
        try:
            cfg = json.loads(CONFIG.read_text())
        except (OSError, ValueError):
            return self.reply(404, {"error": "TakesHelper has never run (no ~/.config/takes/helper.json)"})
        q = {k: v[0] for k, v in parse_qs(url.query).items()}
        folder, probe = q.get("folder", ""), q.get("probe", "")
        if "/" in folder or folder in (".", "..") or not probe or "/" in probe:
            return self.reply(400, {"error": "bad folder or probe"})
        root = Path(cfg.get("takesRoot", "~/Movies/Takes")).expanduser().resolve()
        take = root / folder if folder else root
        if not (root / probe).is_file():
            return self.reply(404, {"error": f"the recordings folder is not {root}", "root": str(root)})
        if not take.is_dir():
            return self.reply(404, {"error": f"no take folder {folder} in {root}", "root": str(root)})
        self.reply(200, {"path": str(take), "root": str(root), "port": cfg.get("port", 47811), "token": cfg.get("token")})

    def do_POST(self):
        if urlparse(self.path).path != "/api/takes/open-helper":
            return self.reply(404, {"error": "not found"})
        if not self.local_same_origin():
            return self.reply(403, {"error": "forbidden"})
        if not HELPER_APP.exists():
            return self.reply(404, {"error": f"{HELPER_APP} not found"})
        subprocess.run(["open", "-g", str(HELPER_APP)], check=False)
        self.reply(200, {"ok": True})


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
