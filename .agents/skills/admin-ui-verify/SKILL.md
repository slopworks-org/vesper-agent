---
name: admin-ui-verify
description: >-
  Verifies Telegram Admin Mini App UI changes via bun run admin:demo (dark theme
  by default), captures screenshots, uploads them to a secret GitHub Gist
  without committing binaries, and updates the PR description. Use after editing
  Admin Mini App UI or demo data.
---

# Admin UI Verify

Verify changes to `src/admin/web/` or `src/admin/demo.ts` before opening or updating a PR.

1. **Run the demo server.**
   - Start `bun run admin:demo` locally.
   - If the change touches empty states or allowlist/access empty views, also verify with `DEMO_EMPTY=1`.
   - Only if the user explicitly asks to test from a phone, bind on LAN (`0.0.0.0:8788`) and give the local IP URL.

2. **Verify in browser (`preview_*`) — dark theme only by default.**
   - Open the demo with `?theme=dark` and inspect the changed screens and states (validation errors, autocomplete, modals, badges, alignment).
   - Do **not** capture light-theme screenshots by default — dark theme is enough unless the user asks for both or the change specifically modifies theming/light colors.
   - When navigation, routing, or scroll changed, verify `scrollY === 0` on route entry, scroll restoration on Back, and state preservation across reload (`theme` and `#tgWebAppData`).

3. **Capture & host screenshots (never commit PNGs).**
   - Save screenshots to a temp location outside the repo (or delete them before committing) and confirm zero image files appear in `git status` / `git diff`.
   - Upload PNGs to a **secret GitHub Gist** and embed raw Gist image links in the PR body (update existing screenshot section on redesigns).
   - Close browser tabs you opened and stop the local demo server before replying.
