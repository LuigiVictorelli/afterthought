# Afterthought

- Follow the [architecture](docs/architecture.md). Keep the Windows x64 app offline except for player-started imports from Chess.com or Lichess and Claude Code when a player connects or asks a question. Use only the player's Claude subscription. Never read credentials or enable paid usage. Keep the renderer sandboxed, context-isolated, and free of Node and network access.
- Use the pinned Node and npm versions. Follow the [verification skill](.agents/skills/verify-afterthought/SKILL.md) to test both source and the extracted app.
- Use synthetic data only. Automated tests use a fake Claude and never contact a live provider. Keep personal data and paths, credentials, games, databases, handoffs, builds, and proof out of source and history.
- Review each new file before listing its exact path in `.gitignore`. Check the source inventory before staging.
