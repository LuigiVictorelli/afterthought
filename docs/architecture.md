# Architecture

This page gives the reasons and limits that the code cannot show. The types in `src/bridge.ts` define every request, and the tests define the exact rules.

## Processes

- **Main** owns the window, the open attempt, its clock and the sample in `drill.sqlite`. It timestamps the timed move when the move arrives, so slow work in main could turn a legal move into a timeout.
- **The import worker** owns fetching, parsing, `games.sqlite` and the search for practice positions. Keep long work and library access there. The separate database keeps import locks away from the sample. Never hold a write transaction while Stockfish runs, because imports and practice share the library.
- **The renderer** draws and handles input. It gets a file name or a player's name, but never chooses a path or URL for main. Main opens the file picker itself, and the worker builds each provider URL from fixed routes.

A review runs its own Stockfish processes in main while the worker keeps scanning.

The build embeds the piece sprite in the HTML so that a redraw paints every piece in the same frame. It embeds the sounds in the renderer bundle so that they need no request or change to the content policy. The audio context suspends when idle, because an open stream can keep Windows awake.

## What the player must not learn early

Before **Start**, the page knows only the side to play and whether it is the sample. Until **Compare** saves the choices, it must not receive the game move, the analysis, the rest of the game, or whether the position is a mistake or a good move. A change in search progress can give that away too, so progress stays frozen after a pick.

## Left out on purpose

These are decisions. Do not add what they leave out.

- The page never shows winning chances as a number.
- **Best** has no grade. **Compare** never mixes search depths.
- Stockfish does not analyze a drill before **Compare**. **Analysis** and **Ask Claude** need a completed review.
- Illegal moves and a canceled promotion never pause the clock. A late move counts as no move.
- Review opens on the starting position with no line selected. Playback controls stay hidden until one is selected. A selected line plays once, then stops. New analysis never replaces a line while it plays. The game never plays by itself.
- Jumps, resets and restored boards make no sound. Sounds never overlap, and a delayed one is dropped. Muting works even while other controls are locked.
- The calculation view omits the timed choice. The player can return to it through **Intuitive**.
- The app never guesses a clock or move time. If the game has no reliable time, it shows none. Times are cut, never rounded up, and show tenths only below ten seconds.
- A comparison from an earlier run keeps its scores and labels.
- Practice uses only the player's own moves. It leaves out undated games when a date range is set. It also leaves out positions with one legal move or at most 10% winning chances, good moves on the first turn or between nearly equal choices, boards already used, and positions within two half-moves of a used one. Routine recaptures come last.
- A lone interrupted position waits until the player chooses **Play again**.
- An import has no limit on the number of games. Once stopped, it never resumes by itself. It never sends credentials, follows redirects, uploads games or changes a saved game that conflicts. A PGN name is never sent to a site.
- The window denies navigation, popups and permissions.
- Ask saves only the model, effort and connection choice, never the chat. It never uses fast mode. **Disconnect** leaves Claude Code signed in, and the app never changes account settings.
- The header hides **Offline** in Analysis.
- The ZIP does not include Stockfish.

## Saved work

- Save the player's choices before analysis starts. A missing engine, a locked database or a crash must leave them ready to retry.
- An interrupted clock is never a draft or a result. Nothing replaces an unsaved draft.
- A library upgrade keeps all games, attempts and claims. Refuse a version you do not know without changing the file.
- An import retry reads the whole source again, because correspondence games can finish late.
- Never guess who played or which rematch a copy belongs to. Skip the game or keep a separate copy, and count the reason.

## Choosing positions

Practice aims for one well-played move to every two mistakes. The order stays random, so that the player cannot predict which comes next. Even after a streak, either kind can come.

Games come in a saved random order. A new selection shuffles its games again, so that games the last selection left out get an equal chance. During a scan, claims stop at the first unchecked game in that order. Otherwise a queue built under a narrower selection would fill the first draws.

Two rules come from outside:

- Winning chances use the [Lichess curve](https://lichess.org/page/accuracy).
- Speeds use the limits of [Chess.com](https://support.chess.com/en/articles/8705367-why-are-there-different-ratings-in-live-chess) and [Lichess](https://lichess.org/faq#time-controls).

## Ask Claude

Claude Code runs only when the player chooses **Connect Claude** or asks a question. It gets no tools, MCP servers, saved session or inherited environment beyond a short list. It receives positions, lines, scores and the chat. Main never adds names, notes, dates or the saved PGN.

An answer must not cost money. Before each question, main requires a subscription and proof that usage credits cannot pay. If credits are enabled but empty, an automatic reload or a monthly reset can make them spendable during the answer. In that case a fresh process, which receives no chess data, checks again before each set of board results goes out. If the usage reply is missing or unclear, stop.

Claude's moves are untrusted. Main replays each line with chess.js before the page shows it.
