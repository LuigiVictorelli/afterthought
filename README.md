# Afterthought

Practice positions from your own games on Windows x64. Play once against the clock, reconsider, then compare both moves with your game and Stockfish.

## Play from the ZIP

1. Extract the entire Afterthought ZIP into a folder.
2. Download the Windows x86-64 universal ZIP from [Stockfish 19](https://github.com/official-stockfish/Stockfish/releases/tag/sf_19) separately. Extract it.
3. Copy `stockfish-windows-x86-64-universal.exe` beside `Afterthought.exe`. Keep the original filename.
4. Double-click `Afterthought.exe`. Use the same shortcut or executable on later launches.

Afterthought verifies the engine's SHA-256 before each launch. The accepted digest is `45bc8e4969147db9c2eb533810637994619bff0eacc81ccfd9854394901bcbd0`. If the file is missing or different, your choices stay saved. Put the verified file in place and choose **Analyze again**. A completed review reopens without the engine. No shell setup is needed.

Review scores are from White's side. A plus sign is better for White and a minus sign is better for Black. `#3` means White mates in 3 moves, and `#-3` means Black does.

## Import your games

Choose **Import Games** in the header. Pick a source, then start.

| Source | What you give | What happens |
| --- | --- | --- |
| Chess.com | A username | Reads the public archive list, then each listed month in turn |
| Lichess | A username | Streams the public game export |
| PGN files | Your name in the files, then one or more files | Reads them on this PC and sends nothing |

The library keeps completed standard games at every time control, from bullet to daily. The summary counts each skipped game under one reason, such as a variant, a custom starting position, an illegal move or a copy you already have. There is no limit on the number of games.

Each saved game records whether you played White, Black or both, so practice looks only at your own moves. For a site, your side is the one with the username you entered. For PGN files, type your name as the White or Black tag spells it. Capital letters and extra spaces do not matter, but `Ada Bo` does not match `Bo, Ada`. The app never guesses. It skips a game if neither side has your name or if the names in the record disagree. If you import the same game under both players' names, the library marks one copy as both. If several rematches fit, it can keep a separate copy to avoid changing the wrong game.

Use UTF-8 or Windows-1252 for PGN files. If your name uses accents or punctuation, include them as they appear in the file. Copy files from a network share to this PC first. The app does not open them there.

Use **Open the sample review** or **Finish the sample analysis** to return to your saved drill.

You can go back to the drill while an import runs. **Stop import** keeps the games already added. If a month fails, a file is cut short or you close the app, the summary says so. **Retry import** reads the source again and skips the games you have. Nothing resumes until you choose it. If a site asks for a pause, the import waits for at least a minute. For a pause over five minutes, it stops and shows when to retry.

The app contacts Chess.com or Lichess only during an import from that site. It sends the username and the app's name and version. It uses no sign-in, uploads or telemetry. Games stay in `games.sqlite` in the app's profile, separate from the drill. For **Retry import**, that file also remembers your latest import's username, or its PGN name and file paths. A PGN name is never sent to a site.

Afterthought is not affiliated with or endorsed by Chess.com or Lichess.

## Practice your games

1. Open **Import Games** and add games with your name on either side.
2. Open **Choose games**. Select one or more time controls. Drag either end of the date range, or use the arrow keys. **All time** includes games without dates.
3. Choose **Start practice**. Stockfish checks your moves in random games from the whole selection. It includes both mistakes and good moves, even when one move stands out. Positions with only one legal move stay out.
4. Choose a time limit. Press **Start** to reveal the board, with your pieces at the bottom. Your first legal move locks in. If time runs out, you can still calculate.
5. Play a move again from the starting position. Choose your confidence, including **0%** if you guessed. You can add a note under **Reasoning**.
6. Choose **Compare**. The app saves your choices before Stockfish evaluates them. It keeps looking for more positions while you review.
7. Choose **Next position** when you are ready for the clock to start again.

Review opens on the starting position and waits. Select **Intuitive**, **Calculated** or **Best** to play that line once. Pause it, or use the left and right arrow keys to step through it. **Home** returns to the starting position. **End** shows the last move.

**Compare** opens at depth 14. Its scores, labels and best move keep improving up to depth 30 while the practice position is on the board, and every move is always compared at the depth shown. The deepest result is saved. Comparisons you finished earlier stay as they were.

## Analysis

Select **Game** to open the game you really played at the practice position, or **Analysis** to open the position on the board. **Back** or Escape returns to Compare.

The top shows how deep Stockfish has searched and its three best lines. They improve as you watch, up to depth 30. Below them are the moves of your game, with your username over your column. The practice position has a flag. Click a move, use the buttons at the bottom or press the arrow keys. **Home** goes to the start and **End** to the last move. The game never plays by itself.

At the right edge you see how long each player took for a move, White above Black. Longer bars mean more time. The times come from the saved clocks, count any increment and show tenths only below ten seconds. A move without enough clock data shows no time.

Play a move on the board to try your own line. It appears under the move where it leaves the game. **Back to game** drops it.

While a move of the game is on the board, both clocks show the time each player had left, with your opponent above the board and you below. If the game has no time for a position, no clock appears. Lichess games imported by username before clocks were added have none, and importing them again does not add them.

The bar on the left of the board shows Stockfish's score for the position on the board, with your color at the bottom. `M3` means mate in 3. It appears once **Compare** finishes and follows every step, including moves you try. It shows `…` until Stockfish has a score. Without Stockfish it still shows the saved score for the practice position, and a dash elsewhere.

**Best** is Stockfish's top choice. The scores favor White when positive and Black when negative. **Good** means the move lost less than five percentage points of winning chances compared with the best move. If you can checkmate in one move, any move that leaves the game going counts as a **Mistake**, even if you still have a winning position.

If the selection runs out, widen the dates or select another time control. If Stockfish is missing, follow the setup steps above. Your games stay on this computer.

If you switch away or close the app during the clock, that position goes back in the pool. You get a different position next when one is available. Leaving during calculation keeps your draft. Choose **Resume calculation** with matching filters, or **Back to drill** to reopen the last saved attempt.

If a change cannot be saved, a notice stays on the page while the app keeps trying. If you close the app before then, it waits for the save. You can choose **Close anyway**, which may lose the changes since the last save.

**Clear progress** removes practice drafts and results after confirmation. Your games and the separate sample drill stay on this PC.

## Sounds

Each move plays one short sound of real chess pieces. A quiet move, a capture and castling each have their own. Any check or checkmate plays the check sound instead. You hear a sound when you play a move, and when a move plays or you step through it in a review. Jumping to another position is silent. The speaker button in the header mutes everything. The app remembers it for the next launch.

## Ask about a review

1. Open a completed review, choose **Analysis**, then **Ask Claude**.
2. Choose **Connect Claude**. Afterthought checks the native Windows Claude Code installation in `%USERPROFILE%\.local\bin\claude.exe`. Sign in to your Claude subscription in Claude Code itself.
3. Choose a model and effort, then **Start chat**. The defaults are Opus 5.6 and Medium. Select the model below the chat to change either setting.
4. Type a question about the board, choose a suggestion about the practice position, or play a move and choose **Ask about this move**. Claude can be wrong. Replay the line and check Stockfish's lines.
5. Press Escape or choose **Back** to stop a pending answer and return to Compare. Switching to **Moves** keeps it going. Open **Analysis** again to continue the chat. Starting another position or quitting clears the conversation. **Disconnect** leaves Claude Code signed in.

Only connecting or asking starts Claude Code. It checks your subscription once per question when usage credits are off. If credits are enabled but Claude says they cannot pay, chat opens normally. In that case, Afterthought checks again before sending Stockfish results because your balance or monthly limit can change automatically. If credits can pay, Ask stops even when plan time remains. In Claude, open **Settings** then **Usage**, turn off **Usage credits** and retry. Keep them off while asking. Claude Code cannot lock the billing setting between the check and the request. Practice still works if the check fails. Afterthought never uses an API key.

Anthropic receives your question, recent chat, the position, moves and engine analysis. Afterthought leaves out names, saved notes and files. Keep personal details out of your questions. Afterthought saves the picker settings and connection preference locally. It disables Claude Code session storage. Anthropic's own data policies apply.

## Run locally

Use Windows x64 with Node.js 24.24.0, its bundled npm 11.21.3, and Windows `tar.exe`. In PowerShell at the project root, run these commands in order. Stop if any command fails.

```powershell
npm.cmd ci
npm.cmd run setup
npm.cmd run verify
```

Install and setup need network access for locked npm packages and Electron's checksum-verified Windows runtime. The project disables dependency lifecycle scripts. Setup explicitly runs the local Electron installer. No global packages, browser download, accounts, or keys are needed.

Verification checks the TypeScript rules and builds the app. It tests Ask with a fake Claude Code process and imports against synthetic loopback servers and PGN files, never a live site. It checks visible content at launch and at laptop and desktop sizes, renderer isolation, and clean shutdown in both the development window and the extracted app. After checking every extracted file against the build, it runs the full playthroughs on the packaged executable. Use `npm.cmd test` for the full development playthroughs. The test driver uses temporary profiles and loopback debugging ports. The default run covers the missing-engine prompt and saved choices without requiring Stockfish.

For the separate live check, set `AFTERTHOUGHT_VERIFY_ENGINE` to the full path of the downloaded executable before running `npm.cmd run verify` in a clean copy. Only the test driver reads this variable. It places a temporary copy beside each executable and removes it after testing. The app receives no engine variable. The live run exercises both executables in full. It checks Stockfish scores, restored reviews, recovery after the engine returns, and practice picks from synthetic games with known mistakes.

For interactive development with analysis, put the same Stockfish executable beside `node_modules/electron/dist/electron.exe`. Run `npm.cmd start` for an interactive window. Close it with the title bar or Alt+F4.

## Build and inspect

| Command | Result |
| --- | --- |
| `npm.cmd run check` | Strict TypeScript checks, the linter, and a search for names, emails and home folders |
| `npm.cmd run build` | App bundles and preload in `build/` |
| `npm.cmd test` | Run `check`, build, then test the rules, imports and development window |
| `npm.cmd run package` | Unsigned local `dist/Afterthought-win32-x64.zip` |
| `npm.cmd run verify:zip` | Compare the ZIP with the local build, extract, launch, and verify exit |

On a Mac with the same Node.js and npm versions, `npm ci`, `npm run setup` and `npm test` run the same tests on the development app. They skip the practice test that needs the packaged Windows app, and they check the renderer sandbox without its Windows integrity level. Packaging and `verify:zip` need Windows.

Extract the entire ZIP before opening `Afterthought.exe`. Keep its files together. The package includes the English runtime locale and third-party notices. The unmodified cm-chessboard standard piece sprite credits Cburnett, Rfc1394 and shaack under [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/).

The four sounds are cut from [Chess Pieces](https://freesound.org/people/MattyCauldron/sounds/765866/), a recording by MattyCauldron under [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/).

## Review changes

Use the [verification skill](.agents/skills/verify-afterthought/SKILL.md) for an isolated source copy and local screenshots. The literal file entries in `.gitignore` define the public inventory. Add each intended source file there. Keep local evidence outside the repository. Use synthetic data only.

The **Windows foundation** checks run in parallel on every pull request targeting `main` and every push to `main`. Require all five checks in branch rules. The source job runs `check`, the rules and the development startup tests. Each of the drill, imports, practice and review jobs builds and verifies its own ZIP before running its share of the extracted window tests. The workflow has read-only contents access and uploads nothing.

See the [architecture](docs/architecture.md) for scope and process boundaries.

[MIT](LICENSE) © 2026 Afterthought contributors.
