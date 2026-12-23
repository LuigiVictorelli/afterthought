# Afterthought

- Follow the [architecture](docs/architecture.md). Keep the Windows x64 app offline and the renderer sandboxed, context-isolated, and free of Node access.
- Use the pinned Node and npm versions. Follow the [verification skill](.agents/skills/verify-afterthought/SKILL.md) to test both source and the extracted app.
- Use synthetic data only. Keep personal data and paths, credentials, games, databases, handoffs, builds, and proof out of source and history.
- Review each new file before listing its exact path in `.gitignore`. Check the source inventory before staging.
