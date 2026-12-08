# Prompter Studio — Media Team Queue Contract (v1)

Any AI agent or script (PolarRank, StalkChain, Handsome Finance, YouTube, Shorts, Loom lead outreach) can preload scripts for Antoine's morning recording session.

Works **offline** (even when Prompter Studio / Chrome is closed) by writing `.json` files into `~/.prompter-studio/queue/`.

## Quickest Way: `prompter-enqueue` CLI

Installed at `~/.local/bin/prompter-enqueue`:

```bash
prompter-enqueue \
  --project "PolarRank" \
  --title "Loom for Acme Corp" \
  --format loom \
  --priority high \
  --url "https://acme.com" \
  --brief "60s personalized Loom for Sarah (CEO). Open on their homepage, show the 0% ChatGPT citation gap, offer a 10-min walkthrough." \
  --script "# 1. Hook\nHey Sarah, I just ran your site through PolarRank..."
```

Or pipe a script file via stdin / `--script-file`:

```bash
prompter-enqueue --project "StalkChain" --title "Whale Pickup" --format pickup \
  --brief "2 pickup lines to splice at 02:14" --script-file /tmp/pickup.txt
```

List what's waiting to be recorded:

```bash
prompter-enqueue --list
```

## JSON Schema (`~/.prompter-studio/queue/<id>.json`)

```json
{
  "schemaVersion": 1,
  "id": "2026-12-05_polarrank-loom-acme",
  "project": "PolarRank",
  "title": "Loom for Acme Corp",
  "format": "loom",
  "priority": "high",
  "brief": "60s personalized Loom for Sarah (CEO). Open on their homepage and show the AI search gap.",
  "url": "https://acme.com",
  "source": "polarrank-outreach-agent",
  "status": "pending",
  "createdAt": "2026-12-05T02:00:00Z",
  "script": "# 1. Hook\nHey Sarah, I just ran PolarRank on Acme...",
  "thumbnailPath": "/optional/path/to/thumb.png",
  "animationPath": "/optional/path/to/anim.mp4",
  "outputFolder": "/optional/delivery/folder"
}
```

- `format`: `"long"` | `"short"` | `"pickup"` | `"loom"` (optional)
- `priority`: `"high"` | `"normal"` | `"low"` (optional, defaults to `"normal"`; `high` sorts to the top)
- `url`: optional link shown in the Director Brief (e.g. a lead's website for a Loom, or a research doc)
- `status`: `"pending"` | `"done"` (Prompter Studio automatically marks an item `"done"` when Antoine finishes recording it)

## HTTP API (when `serve.py` is running on `127.0.0.1:8765`)

- `GET  http://127.0.0.1:8765/api/queue` — list all items
- `POST http://127.0.0.1:8765/api/queue` — enqueue a JSON payload
- `POST http://127.0.0.1:8765/api/queue/status` — `{ "id": "...", "status": "done" | "pending" | "delete" }`
