# Afterthought

Practice positions from your own chess games on Windows x64. Play a move against the clock, reconsider without one, then compare both moves with your game and Stockfish.

## Install

There is no ready-made download yet.

1. Install [Node.js 24.24.0](https://nodejs.org/dist/v24.24.0/node-v24.24.0-x64.msi). It includes the right npm.
2. On this GitHub page, choose **Code**, then **Download ZIP**. Extract it.
3. Open the extracted folder that contains `package.json`. On Windows 11, right-click an empty area and choose **Open in Terminal**. On Windows 10, hold Shift, right-click and open PowerShell.
4. Run these commands in order. Stop if one fails.

   ```powershell
   npm.cmd ci
   npm.cmd run setup
   npm.cmd run package
   ```

5. Extract all of `dist\Afterthought-win32-x64.zip` into a folder you want to keep. Keep its files together.
6. Download the Windows x86-64 universal ZIP from [Stockfish 19](https://github.com/official-stockfish/Stockfish/releases/tag/sf_19) and extract it. Copy `stockfish-windows-x86-64-universal.exe` beside `Afterthought.exe`. Keep its name, because the app accepts only that exact file.
7. Double-click `Afterthought.exe`.

## Import your games

Choose **Import Games**, then a source:

- **Chess.com or Lichess.** Enter your username. You do not sign in.
- **PGN files.** Enter your name as the White or Black tag spells it, then choose the files. Capital letters do not matter, but `Ada Bo` does not match `Bo, Ada`. Copy files from a network share to this PC first.

You can practice while an import runs. Only finished standard games count. If an import stops early, **Retry import** reads the source again and skips the games you have.

## Practice

1. In **Choose games**, pick time controls and dates, then **Start practice**. Stockfish looks for your mistakes and your good moves, in random order.
2. Choose a time limit and press **Start**. Your first legal move locks in. If time runs out, you go on without one.
3. Play a move again with no clock. It can be the same one. Set your confidence, and add a note under **Reasoning** if you like.
4. Choose **Compare**. Select **Intuitive**, **Calculated** or **Best** to play that line.
5. Choose **Next position**. If one is ready, the clock starts at once.

**Good** means the move cost less than five percentage points of winning chances. If you had mate in one, any move that lets the game go on is a **Mistake**. The scores can still change while Stockfish searches deeper, up to depth 30.

If you leave during the clock, the position goes back in the pool. If you leave later, your draft is kept.

## Analyze

In a review, **Game** opens your real game at that position, and **Analysis** opens the position on the board. Play a move to try your own line. The bars beside the moves show how long each player took. Clocks and times appear only if the game recorded them.

## Ask Claude

You need a Claude subscription and [Claude Code](https://code.claude.com/docs/en/setup) installed with its native Windows installer.

1. Sign in to your subscription in Claude Code.
2. In Claude, open **Settings**, then **Usage**, and turn off **Usage credits**. Keep them off while you ask. Afterthought checks before each question and stops if credits could pay, but it cannot lock that setting.
3. In a review, open **Analysis**, then **Ask Claude**, and choose **Connect Claude**.

Claude can be wrong. Check its line against Stockfish. Leaving **Analysis** stops an answer. The next position clears the chat.

## Privacy

Your games and results stay on this PC. There is no telemetry. The app goes online only for two things you start:

- An import sends Chess.com or Lichess the username and the app's name and version.
- A question sends Anthropic your question, the recent chat, the position, moves and engine analysis. It leaves out saved names, dates, notes and files, so keep personal details out of your questions. Connecting and asking also check your subscription online. Anthropic's data policies apply.

## Develop

Install tools with the first two commands above. `npm.cmd start` builds and opens the app. For analysis there, put the Stockfish file in `node_modules/electron/dist`, and remove it before testing. Tests need a Git clone. `npm.cmd test`, or `npm test` on a Mac, runs the checks and tests. `npm.cmd run verify` also builds and tests the ZIP. `npm.cmd run deploy -- <PC>` tests `main` and sends it to another PC. **Installing it permanently deletes all games, results and settings, with no backup.** Read [AGENTS.md](AGENTS.md) before changing anything.

## Credits

Afterthought is not affiliated with or endorsed by Chess.com or Lichess. The chess pieces are the unmodified cm-chessboard standard sprite by Cburnett, Rfc1394 and shaack under [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/). The sounds are cut from [Chess Pieces](https://freesound.org/people/MattyCauldron/sounds/765866/) by MattyCauldron under [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/).

[MIT](LICENSE) © 2026 Afterthought contributors.
