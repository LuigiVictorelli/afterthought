# Architecture

The Electron main process owns one Windows x64 window and a local profile. The private origin serves the HTML, stylesheet and renderer bundle. The build embeds the piece sprite in the HTML so a redraw can paint every piece in the same frame. A sandboxed preload exposes one request method each for the drill, imports, practice and review questions. The renderer has no Node, network, filesystem or database access. The main process accepts requests only from its window's main frame. It denies navigation, popups and permissions.

## Decisions

The session in `src/session.ts` owns the active position, attempt, and clock. A position is either a claimed board or a Black-to-move sample. chess.js supplies legal moves, notation, and resulting positions. cm-chessboard draws the board from the player's side. The renderer owns pointer gestures, visual timing, and editable reflection.

Pure TypeScript rules in `src/drill.ts` take the legal moves, current state, request and time. The first legal move locks only if main receives it strictly before the monotonic deadline. Late releases count as no move. The calculation view omits the timed choice. The player can revisit it through the Intuitive stage. Compare requires a legal second move and a confidence value, including zero. Only Compare and recovery of a saved comparison can start drill analysis.

## Comparison

The sample uses the existing `drill.sqlite` row in main. Practice uses the worker's `games.sqlite`. Compare commits both moves, confidence, note, and the local calendar date before starting analysis. An unavailable engine or failed result write leaves a retryable comparison. A saved review opens without an engine.

Main starts a separate Stockfish 19 process for Compare while the worker continues scanning. Both verify the digest of `stockfish-windows-x86-64-universal.exe` beside the executable and use UCI over pipes. Compare repeats the picker's top-two search at depth 14, scores the game move first, then scores any remaining distinct choices. A restricted search cannot outrank the best move. Each line includes up to eight half-moves. Stored scores favor the mover. The review converts scores to White's perspective and grades moves from the mover's side.

Review opens on the original position with no line selected. Selecting a row plays that line alone, then stops. The page can pause, resume, replay or step through it. Intuitive, Calculated and Game show grades. The page never shows winning chances.

## Ask a question

Main accepts coach requests only during a completed review. The renderer pauses review playback, keeps its place and lets the player try moves with chess.js. Main replays every requested branch from the active root. Stockfish evaluates displayed positions and Claude's board requests locally at depth 14. Scores favor White.

Only Connect and Ask start the player's native Claude Code. Each process uses safe mode, an environment allowlist, no tools or MCP servers, no session persistence and standard speed. At connection and before each question, main asks for structured `get_usage` with `skip_behaviors`. It requires a subscription, current plan data and confirmation that credits cannot pay or are explicitly disabled when that field is absent. One check covers the question when Claude reports credits off and either explicitly disabled by the user or never enabled. Otherwise a fresh Claude Code process rechecks before sending board results because auto-reload or a monthly reset can make credits spendable. That process receives no chess data. An overage signal stops the answer. Missing or incompatible details stop the request. Account settings stay under the player's control.

The prompt includes the question, the last twelve completed exchanges, the root, the displayed branch and four review lines when available. Claude can request two rounds of local checks. Main validates each complete playback line with chess.js before returning text and moves. The renderer escapes both sides of the chat. Closing aborts the CLI and local searches. Changing attempts clears both in-memory histories. The profile stores only the model, effort and connection preference for Ask. Neither SQLite schema changes.

## Imports

Main validates each request down to a provider and a username that matches a fixed pattern, or to a trimmed player name for PGN files. A request never carries both. Main opens the PGN picker itself, after it accepts the name. The page cannot supply a URL or path, and it receives only file names and the name or username of the latest import.

The first import or practice request starts one worker thread. The worker owns fetching, parsing and `games.sqlite`. Main timestamps the timed move on receipt, so a long replay there could turn a legal move into a timeout. A separate database keeps import locks away from drill saves.

The worker builds every provider URL from fixed routes, with Node's `fetch`. It sends no credentials and follows no redirects. For Chess.com it takes only the year and month from each listed archive and reads one month at a time, newest first. Lichess is one NDJSON stream. A request fails after 60 seconds of silence, however long the whole export takes. A 429 pauses that provider for at least a minute, or longer if `Retry-After` says so. The pause is saved and applies to later imports.

On Windows, the worker opens a PGN file only if its path starts with a drive letter. On other systems, where only the tests run, the path must start with a single slash. It refuses any other path, including one that starts with a network server name, before reading it.

Files and streams are split into records of at most 1 MiB. The worker replays mainlines with chess.js. It can reuse validation for identical moves and result markers from the current or preceding import. For each import it remembers the first 512 distinct validated lines whose moves already match the replay output and fit in 2,048 characters. It checks headers, provider claims and player identity on every record. A game must be standard, start from the ordinary position, and end with a result that agrees with its tags, provider record and final position. Every other record is counted under one reason.

Every saved game has `user_sides`, constrained to 1 for White, 2 for Black or 3 for both. A name matches only if it is identical after Unicode composition, lowercasing and whitespace cleanup. Chess.com names come from `white.username` and `black.username`, and Lichess names from the `name` and `id` of each `players` user. The PGN `White` and `Black` tags must agree with them, and they stand in when a provider name is missing. Tags such as `?`, `NN`, `Unknown` and `Anonymous` identify nobody. Two different names for one side, or a provider account on both sides, count as `playerConflict`. A PGN game with the requested name on both sides is saved as 3. A game without that name counts as `noPlayer`.

A provider game ID, from the API or a PGN `Link` or `Site` tag, identifies a game. Without one, players, date, result and moves must match. A known ID, start time, time control or round that differs keeps rematches apart. If the same ID arrives with different moves, a different result or a different known player, the library leaves the saved game unchanged and reports the conflict. A unique match or an exact match on all rematch details adds its side to the saved game. If several candidates fit, a new ID, side or rematch detail stays separate. A plain copy that adds nothing counts as a duplicate.

When a linked game gains a missing date or player, its new fingerprint may match an unlinked copy. If exactly one copy matches and the known rematch details agree, the linked row takes its sides and any missing details. The same transaction saves the other row's source and original text in `merged_pgn` before removing the duplicate. Multiple candidates stay separate.

Each batch commits games, counts and run state in one transaction. A run ends as `done`, `partial` or `interrupted`. A run found `running` when the worker starts was cut off, so it becomes `interrupted`. Retry is explicit and rescans the whole source with new counts, because correspondence games can finish late. Copies already saved count as duplicates.

`PRAGMA user_version` holds the library version. The worker checks it on every open inside one write transaction. Only an empty database gets a new library. The worker refuses existing versions 0 through 2 without changing the file. Upgrading from version 3 to version 4 gives each saved game a random rank and keeps all practice work. Version 5 rechecks turns previously marked forced or decided and those after at least six quiet half-moves. A third occurrence takes at least eight half-moves, and the opponent can complete it on the next turn. It preserves games, claims, attempts, and shuffle ranks. Unknown versions are refused. `drill.sqlite` has no part in this.

## Practice

Use `window.practice.send({ kind: 'start', filter: { from: '2024-01-01', to: '2024-12-31', speeds: ['rapid', 'classical'] } })`. The three filter fields are optional. Dates are inclusive calendar days. A bound requires a valid game date and a speed list requires a known matching speed. Without those restrictions the scan includes undated or unclassified games.

The import worker prefers Chess.com `time_class` and Lichess `speed`, even when a provider enriches an earlier PGN. Otherwise it uses exported labels or the initial seconds plus forty increments. [Chess.com](https://support.chess.com/en/articles/8705367-why-are-there-different-ratings-in-live-chess) switches at 180 and 600 seconds. [Lichess](https://lichess.org/faq#time-controls) switches at 180, 480 and 1500 seconds, with games under 30 seconds in a separate UltraBullet class. For clocks without a known site, use the four bands with the Lichess boundaries, including short games in bullet.

The worker groups games by month and speed for `facets`. Changing the range only sums local counts. All time includes undated games. Other includes unclassified games.

Call `{ kind: 'next' }` for a matching draft or a fresh attempt, or `{ kind: 'status' }` to check progress without claiming. Main holds the proposed position until the renderer sends `{ kind: 'accept' }` through the drill channel. A canceled request leaves the active calculation available for edits. An empty queue returns status with the state, matching game count and completed count. While scanning, wait at least half a second between status checks on large libraries. A new start replaces the filter. After `{ kind: 'stop' }`, relaunch or an engine failure, start again to reuse all committed work. The worker cancels the current engine search before replacing the process or exiting. Imports and practice share the worker and database. Neither holds a write transaction while Stockfish runs.

Changing the selection after a claim shuffles matching games within each round. Reopening the same selection keeps the ready queue. This gives unplayed games from the previous selection an equal chance when the filter widens. Background refills keep the order. It scans matching games in rank order and skips checked ones. When practice next needs a game, it shuffles matching imports into the remaining games of the selection. Other imports wait for a selection that includes them. Clearing progress reshuffles the library.

During a scan, the reserve and new claims use only games up to the first matching unchecked game. That keeps a queue built under a narrower filter or an older version from taking over the first draws. Compare moves its game to the next round of the shuffle. Larger mistakes still come first within a game. When the scan ends or the engine fails, all checked games are available.

The worker reuses a digest-checked Stockfish process with one thread. Each position starts with a fresh search. Practice and Compare replay the moves leading to the board so Stockfish sees repetitions. Stockfish ranks two moves from the player's side. If the game move is outside the pair, a restricted search scores it at the same root. The first pass uses depth 10. The worker verifies candidates and apparent single winning moves at depth 14.

The [Lichess winning chance curve](https://lichess.org/page/accuracy) converts a centipawn score into a percentage for the mover. A forced mate scores 0 or 100. The shared `goodEnough` rule in `src/practice.ts` accepts a loss of less than five percentage points against the best move. A position with only one legal move or at most 10% winning chances stays out. When Stockfish finds mate in one, practice and review accept any immediate checkmate and mark every other move as a mistake. Otherwise, if the runner-up loses at least five points, finding the best move counts as well played and losing at least five points counts as a mistake.

A loss of at least 15 percentage points counts as a mistake even within one band. A smaller loss of at least five points must lose an advantage above 55% or give the opponent an advantage by falling below 45% from at least 45%. For a well-played example, the player must find the best move after the first full turn. The next best move must cost at least one point. This leaves out routine choices between nearly equal moves. Well-played captures back on the same square have priority -1 unless they give mate. They fill a gap only after scanning ends and other good moves run out.

SQLite saves each decision or rejection by game and one-based ply. A pick waits until the next turn of the same color has been checked or the game ends. Larger neighboring mistakes take precedence. The scanner pauses with at least four distinct mistakes across four games and two distinct well-played moves across two games in reserve. Taking picks resumes scanning. The API reports `scanning` during both phases. After a pick, `status` repeats the snapshot from that claim until the next `next`, `start` or `stop`. The worker can refill without giving away the verdict through a progress change. Completed sides are tracked separately so a newly gained side remains eligible. Copy merges carry checkpoints and claims to the surviving game.

A claim draws at random when both kinds are available. A well-played move starts with a one-in-three chance. The last twelve claims shift that chance toward the target mix across restarts and filter changes. After two well-played moves or five mistakes in a row, the other kind has a 95% chance when available. Either kind can still come next.

During a scan the queue waits for both kinds unless four distinct mistakes are ready. Once scanning ends, remaining mistakes can still be claimed. If only good moves remain, the queue releases one after two mistakes. At Ready the renderer receives only the side and whether the drill is a sample. Starting the clock reveals the board, last move, and legal moves. The game move, analysis, and verdict stay private until Compare.

The claim transaction skips positions within two plies of a previous claim in that game. The first four FEN fields identify the same board across games and filters. Claiming also writes a ready attempt in the same transaction. The clock starts after the worker records the timed stage. A lock saves the first move or a real timeout. Later draft saves keep the calculated move, confidence, and note. Merges retain the same position key.

Leaving during the clock drops the active session. An interrupted turn never counts as a draft or result. Its claim excludes the board until a replacement is chosen, then the worker releases it back into the pool. A lone interrupted position requires an explicit replay. Closing during calculation retains the draft. Clear progress deletes attempts and claims together, preserving imports, scan checkpoints, and the independent sample.

## Packaging

The local ZIP contains named Electron runtime files, the main, import worker and renderer bundles, preload, local assets, manifest and licenses. Verification checks the exact inventory and every extracted byte before launching the executable. The engine stays external.
