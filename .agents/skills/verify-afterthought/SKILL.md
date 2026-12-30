---
name: verify-afterthought
description: Explore the packaged Afterthought chess drill interactively with Playwright or verify the Windows x64 Electron window, offline isolation, source inventory and ZIP.
---

# Verify Afterthought

On a Mac, run `npm test`. It covers the development app. Packaging needs Windows, so rely on GitHub's checks for the extracted app and say that you did.

On Windows, launch from a copy. Then choose **Drive** for a playtest or **Scripted checks** for regression evidence.

## Launch

From the repository root in PowerShell, make one proof folder per run. Save its path. The helper checks paths against `.gitignore` and includes uncommitted edits.

```powershell
$proof = node .agents/skills/verify-afterthought/clean-copy.mjs
if ($LASTEXITCODE) { throw 'Source check failed' }
$proof
Push-Location -LiteralPath (Join-Path $proof 'Afterthought [1] ~')
npm.cmd ci
if ($LASTEXITCODE) { throw 'Install failed' }
npm.cmd run setup
if ($LASTEXITCODE) { throw 'Setup failed' }
```

For live analysis, set `AFTERTHOUGHT_VERIFY_ENGINE` to the full path of the Stockfish file that the [README](../../../README.md) names. Keep it outside the copy. The drivers place and remove their own copies.

## Drive

```powershell
npm.cmd run package
if ($LASTEXITCODE) { throw 'Package failed' }
node .agents/skills/verify-afterthought/explore.mjs
```

The extracted app starts with a fresh profile and no engine. Keep its terminal open and send one command per line. With Codex, use `exec_command` with `tty: true`, then `write_stdin` with a line that ends in `\r`. Codex can ignore a `workdir` with brackets, so run `Set-Location -LiteralPath` in the session first.

After each command, the driver prints an accessibility snapshot and the path of a screenshot. Look at both before the next command. Use the screenshot for pieces and highlights. The real clock keeps running, so never queue moves. Never read hidden state, call IPC or edit storage.

| Input | Effect |
| --- | --- |
| `look` | Capture again without input |
| `click <name>` | Click the button with this full name |
| `click-at <number> <name>` | Click one of several buttons with the same name, counted from 1 |
| `tap <square>`, `drag <from> <to>` | Play a move |
| `mark <square>`, `arrow <from> <to>` | Right-click or right-drag on the board |
| `row <name>` | Select Intuitive, Calculated, Game or Best as scores change |
| `scrub <from%> <to%>` | Drag along the confidence scale in steps of 25% |
| `key <key>` | Press a Playwright key, such as ArrowRight |
| `reasoning`, `note <text>` | Open or close the note, or fill it |
| `source <name>` | Choose Chess.com, Lichess or PGN files |
| `username <text>` | Fill the username. **Start import** then contacts the live site, so do this only if the task asks for it. |
| `player <name>`, `pgn <full path>` | Fill the name, then import one synthetic file |
| `engine on`, `engine off` | Add or remove Stockfish beside the app |
| `reopen` | Restart with the same profile |
| `quit` | Close the window and end the session |

Use **Connect Claude** or send a question only if the task asks for a live check.

If something looks wrong, use `look`, then `reopen`. Check each feature in the [feature map](features/README.md). Finish with `quit`, even after a failure, and check for exit 0. The printed evidence folder must still hold the screenshots. Report only what you tried. Separate driver failures from app behavior.

## Scripted checks

Run once without `AFTERTHOUGHT_VERIFY_ENGINE`. Then run again with it in a fresh copy.

```powershell
$env:AFTERTHOUGHT_SCREENSHOT = Join-Path $proof 'window.png'
npm.cmd run verify
if ($LASTEXITCODE) { throw 'Verification failed' }
```

The full window tests run on the extracted app. The development app gets them only with the engine or through `npm.cmd test`, and it always skips the practice scan.

Open every `window-*.png` in the proof folder. Check for clipped or overlapping text and a cropped board or evaluation bar. Promotion buttons overlay the practice board and sit above it in Analysis. Check square and piece visibility in forced colors.

## Clean up

Never end processes by name. After a failure, keep the whole proof folder until the problem is fixed. After a pass, move out anything you must deliver, such as `dist/Afterthought-win32-x64.zip`. Close other shells in the copy, then remove only your own:

```powershell
Remove-Item Env:AFTERTHOUGHT_SCREENSHOT, Env:AFTERTHOUGHT_VERIFY_ENGINE -ErrorAction SilentlyContinue
Pop-Location
'Afterthought [1] ~', 'index', 'objects' | ForEach-Object { Remove-Item -LiteralPath (Join-Path $proof $_) -Recurse -Force -ErrorAction Stop }
```

The screenshots stay until the T3 thread settles.
