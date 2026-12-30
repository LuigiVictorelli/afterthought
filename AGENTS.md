# Afterthought

- Follow the [architecture](docs/architecture.md). Keep the Windows x64 app offline except for player-started imports from Chess.com or Lichess and Claude Code when a player connects or asks a question. Use only the player's Claude subscription. Never read credentials or enable paid usage. Keep the renderer sandboxed, context-isolated, and free of Node and network access.
- Follow the [verification skill](.agents/skills/verify-afterthought/SKILL.md) to test both source and the extracted app.
- T3 runs the actions in `t3.json`. A new worktree starts with its tools installed. When its thread settles, `scripts/clean.mjs` deletes `node_modules`, `build`, `dist` and the checkout's `test-*` folders in the temp folder. If you resume a settled thread, run `npm ci` and `npm run setup` again. Keep anything worth saving outside those folders.
- Use synthetic data only. Automated tests use a fake Claude and never contact a live provider. Keep credentials, games, databases, handoffs, builds, and proof out of source and history.
- Review each new file before listing its exact path in `.gitignore`. Check the source inventory before staging.

## Checks

`npm run check` takes about ten seconds and also runs at the start of `npm test`, on your machine and on GitHub. Run it as you write. When a mistake comes back, add a check for it here instead of a written rule.

| Mistake | What catches it |
| --- | --- |
| A property or reply that does not exist | `npm run typecheck` |
| The wrong Node.js or npm version | `devEngines` in `package.json`, which stops every `npm` command that installs or runs a script |
| A promise that nothing waits for, or an unused or undefined name | `npm run lint` |
| A test folder that `scripts/clean.mjs` cannot find | `npm run lint` |
| A file deleted without retries while Windows may still hold it | `npm run lint` |
| A draw decided by a chess.js board, which forgets the moves before its own start | `npm run lint` |
| A header status or drawing hint that wraps at some window width | `npm test` |
| A name, username, email address or home folder in a file, commit or pull request description | `npm run personal` |
