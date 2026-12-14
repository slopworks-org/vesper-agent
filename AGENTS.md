# vesper-agent

Check command: `bun run check`.
Live E2E tests (real Telegram + OpenRouter): `bun run test:e2e` (interactive check: `bun run e2e:chat "<message>"`). Credentials persist across worktrees in `~/.config/vesper-agent/e2e.env` (set up once with `bun run e2e:auth`).

### Definition of done

- **English only** across code, comments, docs, commits, issues, and PRs (except localization).
- **Branching & PRs:** never commit to `main` or merge locally; branch off `origin/main` as `<type>/<short-task>` (`fix/`, `feat/`, `refactor/`, `chore/`), one cohesive change per PR, squash-merge on GitHub.
- **PR title & commits:** conventional commit with a required scope (enforced by `.github/workflows/pr-title.yml`; add new scopes there) and zero AI attribution in commits, PR title, or PR body.
- **UI changes:** include screenshots in the PR description (e.g., captured via `bun run admin:demo` and hosted externally such as a secret GitHub Gist or PR upload — never commit screenshot files to the repository).
- **Before opening:** `bun run check` green, then open the PR and report its URL.
