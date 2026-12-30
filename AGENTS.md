# Afterthought

- Read the [architecture](docs/architecture.md) before you change `src`. Follow the [verification skill](.agents/skills/verify-afterthought/SKILL.md) to test your change.
- Keep the Windows x64 app offline except for player-started imports from Chess.com or Lichess, and Claude Code when a player connects or asks a question. Use only the player's Claude subscription. Never read credentials or enable paid usage.
- Keep the renderer sandboxed, context-isolated, and free of Node and network access.
- Use synthetic data only. Automated tests use a fake Claude and never contact a live provider. Keep credentials, games, databases, handoffs, builds, and proof out of source and history.
- Git ignores every file that `.gitignore` does not name. Review each new file, then list its exact path there.
- When a T3 thread settles, `scripts/clean.mjs` deletes `node_modules`, `build`, `dist` and this checkout's temporary test folders. Keep anything worth saving elsewhere. If you resume a settled thread, run `npm ci` and `npm run setup`.
- Run `npm run check` as you write. When a mistake comes back, add a check for it instead of a written rule.
