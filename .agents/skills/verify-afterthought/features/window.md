# Scripted offline window checks

The player opens Afterthought, plays one synthetic drill, compares both moves and reopens the saved review.

## Sub-features

One offline window, a timed move, untimed reconsideration, saved choices, engine recovery and clean shutdown.

## How to get to it (user POV)

Open the extracted `Afterthought.exe`. For a private playtest, use [Explore](../SKILL.md#explore) so the window opens with a disposable profile. A normal launch can reopen an existing attempt or focus the window already using that profile. Close with Alt+F4. Closing as soon as the title bar appears is a separate manual check.

## Driving it with Playwright

Follow [Scripted checks](../SKILL.md#scripted-checks) in fresh copies. The test checks that one native window is shown, opaque, and not minimized. It checks the renderer process sandbox in Windows and verifies context isolation.

Check that the Afterthought heading, Chess decision trainer subtitle, and Offline status are visible at launch and at 1366×768 and 1920×1080. The test compares the text bounds with the pixels in a window capture, even when you save no screenshots.

The page must stay at `afterthought://app/` with its stylesheet loaded and no Node globals. Popups, navigation, and connection attempts must fail. Closing the window must exit the process with code zero.

## Play and recover

On the laptop, the test selects **12s**, tries an illegal move and drags a legal one. Check that the calculation view gives no hint of the first move. Pick a second move and **100%**, then choose **Change**. The move and rating clear and **Compare** becomes disabled. Play again, select **0%** and add a note. The test blocks saving once. Check that the move, rating and note survive, then compare again.

- Without an engine, expect saved choices and **Analyze again**. Reopening keeps that prompt.
- With `AFTERTHOUGHT_VERIFY_ENGINE` set, check all four replay rows, the **Best** line and **Reset board**. Reopen without Stockfish and check that the completed review survives.

In both runs, choose **Retry** to clear that attempt. On desktop, resize with the keyboard and by dragging. Select **5s** before **Start**. Hold a piece over a legal target until calculation appears, then release. Expect **No timed move** after comparing without the engine. Reopen and check the board size and saved choices.

The live run restores Stockfish for this last launch. Choose **Analyze again** to keep the attempt. The test blocks saving the result once. Check the storage error, then choose **Analyze again** and expect scores with **Intuitive** still disabled. **Retry** would delete the attempt.

## Gotchas

To check the transparent-window regression, use a separate disposable copy after setup. Append `body { opacity: 0 }` to its `src/style.css`. Run `npm.cmd test` and expect a visibility failure. Run `npm.cmd run package` to build the same change into the ZIP. Then run `npm.cmd run verify:zip`. The inventory and byte checks must pass before the extracted window fails the same visibility check.
