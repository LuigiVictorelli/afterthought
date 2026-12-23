# Afterthought

Play one synthetic middlegame as Black on Windows x64. Start the clock, play a move, then reconsider from the original position. Pick a confidence level and choose **Compare** to run Stockfish. Reopen the app to review the same comparison. **Retry** clears it.

## Play from the ZIP

1. Extract the entire Afterthought ZIP into a folder.
2. Download the Windows x86-64 universal ZIP from [Stockfish 19](https://github.com/official-stockfish/Stockfish/releases/tag/sf_19) separately. Extract it.
3. Copy `stockfish-windows-x86-64-universal.exe` beside `Afterthought.exe`. Keep the original filename.
4. Double-click `Afterthought.exe`. Use the same shortcut or executable on later launches.

Compare verifies the engine's SHA-256 before each launch. The accepted digest is `45bc8e4969147db9c2eb533810637994619bff0eacc81ccfd9854394901bcbd0`. If the file is missing or different, your choices stay saved. Put the verified file in place and choose **Analyze again**. A completed review reopens without the engine. No shell setup is needed.

## Import your games

Choose **Import Games** in the header. Pick a source, then start.

| Source | What you give | What happens |
| --- | --- | --- |
| Chess.com | A username | Reads the public archive list, then each listed month in turn |
| Lichess | A username | Streams the public game export |
| PGN files | One or more files | Reads them on this PC and sends nothing |

The library keeps completed standard games at every time control, from bullet to daily. The summary counts each skipped game under one reason, such as a variant, a custom starting position, an illegal move or a copy you already have. There is no limit on the number of games.

You can go back to the drill while an import runs. **Stop import** keeps the games already added. If a month fails, a file is cut short or you close the app, the summary says so. **Retry import** reads the source again and skips the games you have. Nothing resumes until you choose it. If a site asks for a pause, the import waits for at least a minute. For a pause over five minutes, it stops and shows when to retry.

The app contacts a site only while your import from it runs. It sends the username and the app's name and version. It uses no sign-in, uploads or telemetry. Games stay in `games.sqlite` in the app's profile, separate from the drill. For **Retry import**, that file also remembers the username or file paths of your latest import. The drill still uses its synthetic position.

Afterthought is not affiliated with or endorsed by Chess.com or Lichess.

## Run locally

Use Windows x64 with Node.js 24.24.0, its bundled npm 11.21.3, and Windows `tar.exe`. In PowerShell at the project root, run these commands in order. Stop if any command fails.

```powershell
npm.cmd ci
npm.cmd run setup
npm.cmd run verify
```

Install and setup need network access for locked npm packages and Electron's checksum-verified Windows runtime. The project disables dependency lifecycle scripts. Setup explicitly runs the local Electron installer. No global packages, browser download, accounts, or keys are needed.

Verification checks the TypeScript rules and builds the app. It tests imports against synthetic loopback servers and PGN files, never a live site. It tests the development window, builds a ZIP, checks every extracted file, and repeats the test on the packaged executable. Each run checks visible content at launch and at laptop and desktop sizes, renderer isolation, and clean shutdown. The test driver uses temporary profiles and loopback debugging ports. The default run covers the missing-engine prompt and saved choices without requiring Stockfish.

For the separate live check, set `AFTERTHOUGHT_VERIFY_ENGINE` to the full path of the downloaded executable before running `npm.cmd run verify` in a clean copy. Only the test driver reads this variable. It places a temporary copy beside each executable and removes it after testing. The app receives no engine variable. The live run checks Stockfish scores, restored reviews, and recovery after the engine returns.

For interactive development with analysis, put the same Stockfish executable beside `node_modules/electron/dist/electron.exe`. Run `npm.cmd start` for an interactive window. Close it with the title bar or Alt+F4.

## Build and inspect

| Command | Result |
| --- | --- |
| `npm.cmd run typecheck` | Strict TypeScript checks without output |
| `npm.cmd run build` | App bundles and preload in `build/` |
| `npm.cmd test` | Build, then test the rules, imports and development window |
| `npm.cmd run package` | Unsigned local `dist/Afterthought-win32-x64.zip` |
| `npm.cmd run verify:zip` | Compare the ZIP with the local build, extract, launch, and verify exit |

Extract the entire ZIP before opening `Afterthought.exe`. Keep its files together. The package includes the English runtime locale and third-party notices. The unmodified cm-chessboard standard piece sprite credits Cburnett, Rfc1394 and shaack under [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/).

## Review changes

Use the [verification skill](.agents/skills/verify-afterthought/SKILL.md) for an isolated source copy and local screenshots. The literal file entries in `.gitignore` define the public inventory. Add each intended source file there. Keep local evidence outside the repository. Use synthetic data only.

The **Windows foundation** job runs on every pull request targeting `main` and every push to `main`. Require that exact check in branch rules when the remote is set up. The workflow has read-only contents access and uploads nothing.

See the [architecture](docs/architecture.md) for scope and process boundaries.

[MIT](LICENSE) © 2026 Afterthought contributors.
