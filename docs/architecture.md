# Architecture

The Electron main process owns one Windows x64 window and a local profile. The private origin serves the HTML, stylesheet and renderer bundle. The build embeds the piece sprite in the HTML so a redraw can paint every piece in the same frame. A sandboxed preload exposes one request method for the drill and one for imports. The renderer has no Node, network, filesystem or database access. The main process accepts requests only from its window's main frame. It denies navigation, popups and permissions.

## Decisions

The synthetic position is a fixed Black-to-move middlegame. chess.js supplies every legal move, notation and resulting position. cm-chessboard draws the board. The renderer owns pointer gestures, visual timing, the provisional second move and editable reflection.

Pure TypeScript rules in `src/drill.ts` take the legal moves, current state, request and time. The first legal move locks only if main receives it strictly before the monotonic deadline. Late releases count as no move. The calculation view omits the timed choice. Compare requires a legal second move and a confidence value, including zero. Only Compare and recovery of a saved comparison can start analysis.

## Comparison

SQLite in the main process stores one attempt per root position in `drill.sqlite`. Compare saves both choices and the reflection before analysis. An interrupted or unavailable engine leaves that record ready to retry. If saving the draft fails, the player can retry with the same move, confidence and note. A failure to store the engine result leaves the saved decisions intact. Successful analysis adds scores and lines in one update. Opening a saved review requires no engine. Retry deletes the attempt. Closing before Compare discards the draft.

A separate native Stockfish 19 process uses UCI over pipes. The app looks beside its own executable for `stockfish-windows-x86-64-universal.exe` and checks the file digest before each launch. One thread ranks all legal moves at depth 10 with MultiPV. Scores are in pawns from Black's perspective or mate distances. The Game row is a synthetic continuation. Best is the engine's choice at this depth. Selecting Best displays up to six half-moves of the engine line.

## Imports

Import Games is the only feature that uses the network. Main validates each request down to a provider and a username that matches a fixed pattern. It opens the PGN picker itself. The page cannot supply a URL or path, and it receives only file names.

The first visit to the screen starts one worker thread. The worker owns fetching, parsing and `games.sqlite`. Main timestamps the timed move on receipt, so a long replay there could turn a legal move into a timeout. A separate database keeps import locks away from drill saves.

The worker builds every provider URL from fixed routes, with Node's `fetch`. It sends no credentials and follows no redirects. For Chess.com it takes only the year and month from each listed archive and reads one month at a time, newest first. Lichess is one NDJSON stream. A request fails after 60 seconds of silence, however long the whole export takes. A 429 pauses that provider for at least a minute, or longer if `Retry-After` says so. The pause is saved and applies to later imports.

Files and streams are split into records of at most 1 MiB. chess.js replays each mainline. A game must be standard, start from the ordinary position, and end with a result that agrees with its tags, provider record and final position. Every other record is counted under one reason.

A provider game ID, from the API or a PGN `Link` or `Site` tag, identifies a game. Without one, players, date, result and moves must match. A known ID, start time, time control or round that differs keeps rematches apart. If the same ID arrives with different moves or a different result, the library keeps the saved game and reports the conflict.

Each batch commits games, counts and run state in one transaction. A run ends as `done`, `partial` or `interrupted`. A run found `running` when the worker starts was cut off, so it becomes `interrupted`. Retry is explicit and rescans the whole source with new counts, because correspondence games can finish late. Copies already saved count as duplicates.

Each game row keeps its source PGN, with clocks and comments, beside the canonical moves. Nothing reads the library yet.

## Packaging

The local ZIP contains named Electron runtime files, the main, import worker and renderer bundles, preload, local assets, manifest and licenses. Verification checks the exact inventory and every extracted byte before launching the executable. The engine stays external.
