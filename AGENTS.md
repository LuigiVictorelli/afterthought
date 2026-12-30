# Afterthought

**Goals**
- Players stop repeating the same mistakes in their real games, by practicing positions from them.
- Their intuition improves, so they find good moves faster.

**Principles**
- Never call a bad move good. A quick score can come first, then get more accurate.
- Practice feels like a real game, so the board and clocks work like Chess.com's. Copy only the parts that were asked for.
- Keep the screen nearly empty, with only the board while the clock runs.
- Lines only play when clicked, and nothing moves abruptly.
- Explain why a move is good or bad. Don't narrate the moves.
- Remember the player's choices, so they don't set the same thing twice.
- AI runs on the player's own subscription, never API keys or credits.
- Extra code has to be worth what it brings. 1,300 lines for a small speedup wasn't.
- Make wrong states impossible.

**Who decides**
- Ask the owner about anything they'd see or hear that these principles or Chess.com don't already settle, removing something, their data, and money.
- Decide yourself how it's built, tested, reviewed and merged, within the rules already set.

**Rules**
- Read the [architecture](docs/architecture.md) before you change `src`. Follow the [verification skill](.agents/skills/verify-afterthought/SKILL.md) to test your change.
- Keep the Windows x64 app offline except for player-started imports from Chess.com or Lichess, and Claude Code when a player connects or asks a question. Never read credentials or enable paid usage.
- Keep the renderer sandboxed, context-isolated, and free of Node and network access.
- Use synthetic data only. Automated tests use a fake Claude and never contact a live provider. Keep credentials, games, databases, handoffs, builds, and proof out of source and history.
- Every bug you find or are told about gets a GitHub issue, even one you fix right away. Add a screenshot if the bug is visual. Name the cause once you know it, and let the fix close it. Issues are public, so keep names, logins and home folder paths out. Report a security problem to the owner, never as an issue.
- Git ignores every file that `.gitignore` does not name. Review each new file, then list its exact path there.
- When a T3 thread settles, `scripts/clean.mjs` deletes `node_modules`, `build`, `dist` and this checkout's temporary test folders. Keep anything worth saving elsewhere. If you resume a settled thread, run `npm ci` and `npm run setup`.
- Run `npm run check` as you write. When a mistake comes back, add a check for it instead of a written rule.
