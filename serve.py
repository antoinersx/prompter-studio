#!/usr/bin/env python3
"""Local server for Prompter Studio: static files, TakesHelper bridge, recording queue, and local Claude formatter.

    python3 serve.py 8765

GET  /api/takes/locate?folder=<take folder>&probe=<file>
     Finds the take folder Chrome just created inside TakesHelper's takesRoot (~/Movies/Takes).
POST /api/takes/open-helper
     Opens ~/Applications/TakesHelper.app (in the background) when the page can't reach its socket.
GET  /api/queue
     Lists preloaded scripts from ~/.prompter-studio/queue (supports .json and .md files).
POST /api/queue
     Adds a new preloaded script {title, project, brief, script, source} to ~/.prompter-studio/queue.
POST /api/queue/status
     Updates a queued item's status ("pending" | "done" | "delete").
POST /api/format-ai
     Reformats a messy raw script into clean teleprompter lines using the local logged-in Claude CLI.

All API endpoints only answer same-origin / local script requests on localhost.
"""
import datetime, http.server, json, os, re, shutil, subprocess, sys, threading, time
from pathlib import Path
from urllib.parse import urlparse, parse_qs

ROOT = Path(__file__).resolve().parent
CONFIG = Path(os.environ.get("TAKES_CONFIG_DIR", "~/.config/takes")).expanduser() / "helper.json"
HELPER_APP = Path("~/Applications/TakesHelper.app").expanduser()
QUEUE_DIR = Path(os.environ.get("PROMPTER_QUEUE_DIR", "~/.prompter-studio/queue")).expanduser()
SYNC_BIN = Path("~/.prompter-studio/bin/talking-heads-sync").expanduser()
SYNC_LOG = Path("~/.prompter-studio/talking-heads-sync.log").expanduser()
TAKES_ROOT = Path("~/Movies/Takes").expanduser()


def run_sync_push_async(folder_name: str = ""):
    if not SYNC_BIN.is_file() or not os.access(SYNC_BIN, os.X_OK):
        return
    def worker():
        # Wait briefly for TakesHelper to finish writing status.json / share.txt (if running)
        if folder_name and "/" not in folder_name:
            st = TAKES_ROOT / folder_name / "status.json"
            for _ in range(45):
                try:
                    if st.is_file() and json.loads(st.read_text()).get("state") == "ready":
                        break
                except Exception:
                    pass
                time.sleep(1)
        try:
            SYNC_LOG.parent.mkdir(parents=True, exist_ok=True)
            with open(SYNC_LOG, "a", encoding="utf-8") as logf:
                subprocess.run([str(SYNC_BIN), "push"], stdout=logf, stderr=logf, timeout=180, check=False)
        except Exception:
            pass
    threading.Thread(target=worker, daemon=True).start()


def find_claude():
    p = shutil.which("claude")
    if p:
        return p
    for cand in ("~/.local/bin/claude", "/opt/homebrew/bin/claude", "/usr/local/bin/claude"):
        cp = Path(cand).expanduser()
        if cp.is_file() and os.access(cp, os.X_OK):
            return str(cp)
    return None


def slugify(s):
    s = re.sub(r"[^a-z0-9]+", "-", str(s or "script").lower()).strip("-")
    return (s[:48] or "script")


def parse_md_item(path: Path):
    text = path.read_text(encoding="utf-8", errors="replace")
    meta = {}
    body = text
    m = re.match(r"^---\s*\n(.*?)\n---\s*\n(.*)$", text, re.S)
    if m:
        for line in m.group(1).splitlines():
            kv = line.split(":", 1)
            if len(kv) == 2:
                meta[kv[0].strip().lower()] = kv[1].strip().strip('"').strip("'")
        body = m.group(2)
    mtime = datetime.datetime.fromtimestamp(path.stat().st_mtime, datetime.timezone.utc).isoformat()
    return {
        "id": path.stem,
        "project": meta.get("project", ""),
        "title": meta.get("title", path.stem.replace("-", " ").replace("_", " ").strip()),
        "format": meta.get("format", "").lower(),
        "priority": meta.get("priority", "normal").lower(),
        "brief": meta.get("brief", ""),
        "url": meta.get("url", ""),
        "source": meta.get("source", "file"),
        "status": meta.get("status", "pending"),
        "createdAt": meta.get("createdat", meta.get("created_at", mtime)),
        "script": body.strip(),
        "_ext": ".md",
    }


def load_queue():
    QUEUE_DIR.mkdir(parents=True, exist_ok=True)
    items = []
    for p in sorted(QUEUE_DIR.iterdir()):
        if p.name.startswith(".") or not p.is_file():
            continue
        try:
            if p.suffix == ".json":
                d = json.loads(p.read_text(encoding="utf-8"))
                mtime = datetime.datetime.fromtimestamp(p.stat().st_mtime, datetime.timezone.utc).isoformat()
                item = {
                    "id": str(d.get("id") or p.stem),
                    "project": str(d.get("project") or ""),
                    "title": str(d.get("title") or p.stem),
                    "format": str(d.get("format") or "").lower(),
                    "priority": str(d.get("priority") or "normal").lower(),
                    "brief": str(d.get("brief") or ""),
                    "url": str(d.get("url") or ""),
                    "source": str(d.get("source") or ""),
                    "status": "done" if d.get("status") == "done" else "pending",
                    "createdAt": str(d.get("createdAt") or mtime),
                    "script": str(d.get("script") or ""),
                }
                for opt in ("thumbnailPath", "animationPath", "outputFolder"):
                    if d.get(opt):
                        item[opt] = str(d[opt])
                items.append(item)
            elif p.suffix in (".md", ".txt"):
                item = parse_md_item(p)
                item.pop("_ext", None)
                items.append(item)
        except Exception:
            continue
    prio_rank = {"high": 0, "normal": 1, "low": 2}
    pending = sorted(
        [x for x in items if x["status"] != "done"],
        key=lambda x: (prio_rank.get(x.get("priority", "normal"), 1), x["createdAt"]),
    )
    # Within same priority, show newest first
    pending.sort(key=lambda x: x["createdAt"], reverse=True)
    pending.sort(key=lambda x: prio_rank.get(x.get("priority", "normal"), 1))
    done = sorted([x for x in items if x["status"] == "done"], key=lambda x: x["createdAt"], reverse=True)
    return pending + done


def find_queue_file(item_id: str):
    if not item_id or "/" in item_id or "\\" in item_id or item_id in (".", ".."):
        return None
    for ext in (".json", ".md", ".txt"):
        p = QUEUE_DIR / f"{item_id}{ext}"
        if p.is_file():
            return p
    return None


def format_with_claude(script: str, max_chars: int = 34, spell: bool = True):
    claude = find_claude()
    if not claude:
        raise RuntimeError("Local Claude CLI not found (expected `claude` in PATH or ~/.local/bin/claude).")
    max_chars = max(16, min(55, int(max_chars or 34)))
    spell_rule = (
        "Spell out numbers, currency, percentages, and symbols the way they are spoken aloud "
        "(e.g. '$10,400' -> 'ten thousand four hundred dollars', '20%' -> 'twenty percent')."
        if spell else
        "Keep numbers and symbols concise and easy to read at a glance."
    )
    sys_prompt = (
        "You are a teleprompter script formatter for Prompter Studio.\n"
        "Convert the user's raw script into clean, ready-to-read teleprompter text using ONLY these rules:\n"
        "1. Preserve the speaker's exact meaning, facts, and voice. Do NOT invent new content or rewrite their style.\n"
        "2. Strip non-spoken clutter: markdown bold/italics/links/tables/bullet symbols, timestamps, speaker labels, "
        "and editor meta-instructions that should not be spoken.\n"
        "3. Format section headings as `# Short Section Title` on their own line.\n"
        "4. Convert real visual/delivery directions (B-roll, pause, smile, show chart) into concise `[CUE]` tags in ALL CAPS.\n"
        "5. Use `*word*` sparingly for strong spoken emphasis if the raw script clearly emphasizes a word.\n"
        f"6. Break spoken text into natural breath-sized phrases of at most {max_chars} characters per line. "
        "Put a blank line between paragraphs.\n"
        f"7. {spell_rule}\n"
        "8. Output ONLY the formatted teleprompter script — no intro, no explanation, no markdown code fences."
    )
    cmd = [
        claude, "-p",
        "--model", "sonnet",
        "--no-session-persistence",
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--setting-sources", "",
        "--tools", "",
        "--system-prompt", sys_prompt,
    ]
    res = subprocess.run(cmd, input=script, text=True, capture_output=True, timeout=90)
    if res.returncode != 0:
        err = (res.stderr or res.stdout or "").strip()
        raise RuntimeError(err[:300] or f"claude exited with code {res.returncode}")
    out = res.stdout.strip()
    # Strip accidental wrapping code fence if the model ever adds one
    out = re.sub(r"^```[a-zA-Z]*\n", "", out)
    out = re.sub(r"\n```$", "", out).strip()
    if not out:
        raise RuntimeError("Claude returned an empty response.")
    return out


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

    def read_json(self, max_bytes=2_000_000):
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0 or n > max_bytes:
            return None
        try:
            return json.loads(self.rfile.read(n).decode("utf-8"))
        except Exception:
            return None

    def local_same_origin(self):
        host = (self.headers.get("Host") or "").rsplit(":", 1)[0]
        site = self.headers.get("Sec-Fetch-Site")
        return host in ("localhost", "127.0.0.1") and site in (None, "same-origin")

    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/api/queue":
            if not self.local_same_origin():
                return self.reply(403, {"error": "forbidden"})
            q = {k: v[0] for k, v in parse_qs(url.query).items()}
            if q.get("sync") == "1" and SYNC_BIN.is_file() and os.access(SYNC_BIN, os.X_OK):
                try:
                    subprocess.run([str(SYNC_BIN), "pull"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=12, check=False)
                except Exception:
                    pass
            return self.reply(200, {"queueDir": str(QUEUE_DIR), "items": load_queue()})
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
        path = urlparse(self.path).path
        if not self.local_same_origin():
            return self.reply(403, {"error": "forbidden"})

        if path == "/api/takes/open-helper":
            if not HELPER_APP.exists():
                return self.reply(404, {"error": f"{HELPER_APP} not found"})
            subprocess.run(["open", "-g", str(HELPER_APP)], check=False)
            return self.reply(200, {"ok": True})

        if path == "/api/takes/on-saved":
            data = self.read_json() or {}
            folder = str(data.get("folder") or "").strip() if isinstance(data, dict) else ""
            run_sync_push_async(folder)
            return self.reply(200, {"ok": True, "triggered": True})

        if path == "/api/queue":
            data = self.read_json()
            if not isinstance(data, dict) or not str(data.get("script") or "").strip():
                return self.reply(400, {"error": "JSON body with non-empty `script` is required"})
            QUEUE_DIR.mkdir(parents=True, exist_ok=True)
            now = datetime.datetime.now(datetime.timezone.utc)
            title = str(data.get("title") or "Untitled take").strip()
            item_id = slugify(data.get("id") or f"{now.strftime('%Y-%m-%d_%H%M%S')}_{title}")
            item = {
                "schemaVersion": 1,
                "id": item_id,
                "project": str(data.get("project") or "").strip(),
                "title": title,
                "format": str(data.get("format") or "").strip().lower(),
                "priority": str(data.get("priority") or "normal").strip().lower(),
                "brief": str(data.get("brief") or "").strip(),
                "url": str(data.get("url") or "").strip(),
                "source": str(data.get("source") or "").strip(),
                "status": "done" if data.get("status") == "done" else "pending",
                "createdAt": str(data.get("createdAt") or now.isoformat()),
                "script": str(data.get("script")).strip(),
            }
            for opt in ("thumbnailPath", "animationPath", "outputFolder"):
                if data.get(opt):
                    item[opt] = str(data[opt]).strip()
            (QUEUE_DIR / f"{item_id}.json").write_text(json.dumps(item, indent=2) + "\n", encoding="utf-8")
            return self.reply(200, {"ok": True, "item": item})

        if path == "/api/queue/status":
            data = self.read_json()
            if not isinstance(data, dict):
                return self.reply(400, {"error": "bad json"})
            item_id = str(data.get("id") or "")
            status = str(data.get("status") or "")
            p = find_queue_file(item_id)
            if not p:
                return self.reply(404, {"error": "queue item not found"})
            if status == "delete":
                p.unlink(missing_ok=True)
                return self.reply(200, {"ok": True})
            if status not in ("pending", "done"):
                return self.reply(400, {"error": "status must be pending, done, or delete"})
            if p.suffix == ".json":
                d = json.loads(p.read_text(encoding="utf-8"))
                d["status"] = status
                p.write_text(json.dumps(d, indent=2) + "\n", encoding="utf-8")
            else:
                # Convert .md/.txt to .json on status change so status persists cleanly
                item = parse_md_item(p)
                item.pop("_ext", None)
                item["status"] = status
                (QUEUE_DIR / f"{item_id}.json").write_text(json.dumps(item, indent=2) + "\n", encoding="utf-8")
                p.unlink(missing_ok=True)
            return self.reply(200, {"ok": True, "id": item_id, "status": status})

        if path == "/api/format-ai":
            data = self.read_json()
            if not isinstance(data, dict) or not str(data.get("script") or "").strip():
                return self.reply(400, {"error": "paste a script first"})
            try:
                formatted = format_with_claude(
                    str(data.get("script")),
                    max_chars=int(data.get("maxChars") or 34),
                    spell=bool(data.get("spell", True)),
                )
                return self.reply(200, {"ok": True, "text": formatted})
            except subprocess.TimeoutExpired:
                return self.reply(504, {"error": "Claude took too long (>90s). Try a shorter section or use fast Format."})
            except Exception as e:
                return self.reply(500, {"error": str(e)})

        return self.reply(404, {"error": "not found"})


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
