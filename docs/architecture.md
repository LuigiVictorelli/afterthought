# Architecture

The Electron main process owns one Windows x64 window and a local profile. Only the HTML, stylesheet, renderer bundle and piece sprite are served at the private origin. A sandboxed preload exposes one request method. The renderer has no Node, network, filesystem or database access. The main process accepts requests only from its window's main frame. It denies navigation, popups and permissions.

## Decisions

The synthetic position is a fixed Black-to-move middlegame. chess.js supplies every legal move, notation and resulting position. cm-chessboard draws the board. The renderer owns pointer gestures, visual timing, the provisional second move and editable reflection.

Pure TypeScript rules in `src/drill.ts` take the legal moves, current state, request and time. The first legal move locks only if main receives it strictly before the monotonic deadline. Late releases count as no move. The calculation view omits the timed choice. Compare requires a legal second move and a confidence value, including zero. Only Compare and recovery of a saved comparison can start analysis.

## Comparison

SQLite in the main process stores one attempt per root position in `drill.sqlite`. Compare saves both choices and the reflection before analysis. An interrupted or unavailable engine leaves that record ready to retry. If saving the draft fails, the player can retry with the same move, confidence and note. A failure to store the engine result leaves the saved decisions intact. Successful analysis adds scores and lines in one update. Opening a saved review requires no engine. Retry deletes the attempt. Closing before Compare discards the draft.

A separate native Stockfish 19 process uses UCI over pipes. The app looks beside its own executable for `stockfish-windows-x86-64-universal.exe` and checks the file digest before each launch. One thread ranks all legal moves at depth 10 with MultiPV. Scores are in pawns from Black's perspective or mate distances. The Game row is a synthetic continuation. Best is the engine's choice at this depth. Selecting Best displays up to six half-moves of the engine line.

## Packaging

The local ZIP contains named Electron runtime files, bundles, preload, local assets, manifest and licenses. Verification checks the exact inventory and every extracted byte before launching the executable. The engine stays external.
