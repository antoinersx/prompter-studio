# Phone script library

Scripts listed here show up in the phone teleprompter at
[`phone.html`](../phone.html) (GitHub Pages:
https://antoinersx.github.io/prompter-studio/phone.html).

Newest scripts appear first. Paste / Format / Load file still work.

## Add tomorrow's script (one commit)

1. Drop a plain-text or markdown file in this folder, named like
   `YYYY-MM-DD-short-slug.md`. Keep blank lines — they are cut / paragraph
   breaks in the prompter.
2. Add one entry at the **top** of [`manifest.json`](manifest.json):

```json
{
  "id": "2026-01-01-my-video",
  "title": "My video title",
  "date": "2026-01-01",
  "file": "2026-01-01-my-video.md"
}
```

3. Commit and push to `main` (or merge the PR). GitHub Pages updates in about
   a minute. Open phone mode and pull-to-refresh, or tap **↻ Refresh** in the
   Script sheet — the list is fetched network-first so a home-screen shortcut
   does not keep yesterday's cache forever.

No rebuild step. No service-worker rebuild. Just the `.md`/`.txt` file and the
manifest line.
