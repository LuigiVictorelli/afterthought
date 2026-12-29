# Scripted offline window checks

The app opens on **Choose games**. The tests cover the sample, synthetic imports, practice and review questions. In `npm.cmd run verify`, both windows run the startup and isolation test. The other window tests run in the extracted app and, with a live engine, also in the development app. To run them in the development app without an engine, use `npm.cmd test`. The development app always skips the [scan test](#practice-positions).

## Review questions

The window test substitutes a fake Claude process. Check subscription refusal, enabled but unspendable credits, a tried move, line playback, cancellation and settings after restart. The header hides Offline in Analysis, shows Asking Claude while waiting and restores Offline on Back when no import is running. With the verified engine, Claude also requests a local board check. No real account is needed.

## Driving it with Playwright

Follow [Scripted checks](../SKILL.md#scripted-checks) in fresh copies. The test checks that one native window is shown, opaque, and not minimized. It checks the renderer process sandbox in Windows and verifies context isolation.

Check that the Afterthought heading, Chess decision trainer subtitle, and Offline status are visible at launch and at 1366×768 and 1920×1080. The test compares the text bounds with the pixels in a window capture, even when you save no screenshots.

The page must stay at `afterthought://app/` with its stylesheet loaded and no Node globals. Popups, navigation, and connection attempts must fail. Closing the window must exit the process with code zero.

## Play and recover

The tests play the timed move by clicking and by dragging, and check that the capture holds before the board resets. The laptop run rejects an illegal move, changes and replays the calculated move, and blocks saving once. The move, rating and note must survive.

After each comparison, check that the starting position waits with no selected row or playback controls. Reopen from **Choose games** with **Finish the sample analysis** or **Open the sample review** and check again.

- Without an engine, expect saved choices and **Analyze again**. Reopening keeps that prompt.
- With `AFTERTHOUGHT_VERIFY_ENGINE` set, check all four replay rows, the **Best** line and **Starting position**. Reopen without Stockfish and check that the completed review survives.

In both runs, choose **Retry** to clear that attempt. On desktop, resize with the keyboard and by dragging. Select **5s** before **Start**. Hold a piece over a legal target until calculation appears, then release. Expect **No move** after comparing without the engine. Reopen and check the board size and saved choices.

The live run restores Stockfish for this last launch. Choose **Analyze again** to keep the attempt. The test blocks saving the result once. Check the storage error, then choose **Analyze again** and expect scores with **Intuitive** still disabled. **Retry** would delete the attempt.

A separate test writes saved analysis to a new profile and reopens it without an engine. For this Black-to-move sample, expect the opposite sign on nonzero pawn and mate scores, an unsigned `0.00` and the sign key above the rows. The test compares the saved `attempt` rows before and after opening each review. The live sample test compares the displayed scores with the drill response.

## Import games

The test uses a new profile. It covers rejected names, a canceled picker, skip reasons and saved sides, a file that ends mid-game, and **Retry import** after a relaunch. With a stalled Lichess fixture it also covers play during an import, closing mid-import and a locked library.

The test replaces only the native picker and wraps the worker to send requests to loopback. The app has no setting for either. `test/import.test.mjs` covers provider routes, pauses after 429, damaged responses, idle timeouts, record limits, rematches, player identity, copies from both sides, refused library versions and recovery from a snapshot taken between import commits.

## Practice positions

Only the extracted app runs the scan test, through the sandboxed practice API. Separate window tests cover date and speed filters, promotion, draft recovery, comparison, replay and clearing. Check that Escape cancels promotion, the knight choice appears under **Intuitive**, and **Continue calculating** keeps the second move and 0% confidence. In the replay test, mark and clear a square, inspect **Calculated**, then check that **Back to review** restores the last move. Two checks lock `games.sqlite` during an edit. The edit must save by itself after the lock clears. Closing must wait for it or ask before losing it. The test answers the native message in place of the player. Four checks wrap the worker so that a lock or a crash strikes during Compare. A saved comparison must open without an error. One that was not saved must say so and keep the work.

With Stockfish, the test also closes the window mid-scan and mid-clock, then resumes with the same profile. The order varies between runs. The output includes winning chances, sample rejections, first-pick latency and elapsed intervals between observed progress updates after reopening. Without an engine, the extracted check ends after verifying the filters and missing-engine state.

## Analysis

The tests step through four made-up games in both directions. They cover both colors, an increment with a missing time, and a game without clocks. They compare every square, both clocks and every move time with a separate reading of the PGN. They check the names over the columns, the flag on the practice position, that the current move stays in view, that the game never plays by itself, and that the board stays in place when clocks appear. As White and as Black, a second test tries moves, returns to the game, asks Claude and goes back to Compare. Inspect the `game-*` and `analysis-*` captures.

## Stockfish scores

The tests replace Stockfish with a small script that streams depths 1 to 30 and gives each position and depth its own made-up scores. They check that nothing about the evaluation shows before Compare finishes, that the board does not move, and that the bar, depth and lines match every step of two games. They record every frame, so a score or line that stays for one frame of the next position fails. One test holds the script at a depth and checks that all Compare rows share it, that Compare waits while another position is on the board, and that new results keep focus, the selection and an open line. They also check quick stepping, no process left after the review, a missing engine and a draw by repetition. Inspect the `bar-*` captures.

## Squares

The test captures the board at 100%, 125% and 150% scaling in all four themes and at 20 sizes, with some squares marked. Every pixel within three pixels of an edge must have the exact color of one of its two squares.

## Sounds

The app runs with `--mute-audio` and a fake audio output, so the tests are silent and need no sound card. The tests identify each sound that starts by comparing its samples with the WAV files. They cover timed and calculated moves, Analysis with castling, captures, a promotion, checks and mate, a line that plays by itself, and Claude's answer. Opening, jumping, **Home** and **Change** must stay silent. A burst of steps must play only its first and last moves. The output must be silent after muting, and when a missing audio device returns. The mute test also checks that the header fits. Inspect the `mute-*` captures.

## Board arrows

The test compares window pixels. A right-drag must change nothing on the board until release, and the arrow's body must stay inside its head in every direction.

## Progress bars

The test holds the import, search and Compare bars on screen with fake replies. It reads each name from Chromium's accessibility tree and checks contrast in a light and a dark forced-colors palette. Inspect the `forced-*` captures. While Compare waits, every control around its bar except mute must stay locked.

## Gotchas

To check the transparent-window regression, use a separate disposable copy after setup. Append `body { opacity: 0 }` to its `src/style.css`. Run `npm.cmd test` and expect a visibility failure. Run `npm.cmd run package` to build the same change into the ZIP. Then run `npm.cmd run verify:zip`. The inventory and byte checks must pass before the extracted window fails the same visibility check.
