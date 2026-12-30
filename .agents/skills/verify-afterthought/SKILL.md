---
name: verify-afterthought
description: Explore the packaged Afterthought chess drill interactively with Playwright or verify the Windows x64 Electron window, offline isolation, source inventory and ZIP.
---

# Verify Afterthought

Choose **Explore** for a playtest or **Scripted checks** for regression evidence. Both start with Doctor and Launch. For a blind run, use the [play map](features/README.md) only as needed. Leave fixtures, test routes and previous captures closed.

## Doctor

Run from the playable repository root in PowerShell. Check Node 24.24.0, npm 11.21.3 and Windows tar. Review the exact nonignored paths locally. Stop on unexpected files. For scripted verification, review their contents too. Keep all evidence outside the tree.

```powershell
node --version
npm.cmd --version
tar.exe --version
git ls-files --cached --others --exclude-standard
git ls-files --others --ignored --exclude-standard -- src scripts test docs .github .agents
```

The last command must print nothing. Use synthetic data only.

## Launch

Create a fresh proof directory. T3 deletes it when the thread settles. The helper compares the literal file list in `.gitignore` with both Git and the filesystem. It excludes only root Git metadata, dependencies and build outputs. It uses a disposable index and object directory to check out current source, including reviewed working changes. It never commits.

```powershell
$proof = node .agents/skills/verify-afterthought/clean-copy.mjs
if ($LASTEXITCODE) { throw 'Source check failed' }
$proof
Push-Location -LiteralPath (Join-Path $proof 'Afterthought [1] ~')
$PWD.Path
npm.cmd ci
if ($LASTEXITCODE) { throw 'Install failed' }
npm.cmd run setup
if ($LASTEXITCODE) { throw 'Setup failed' }
```

Stop on any failure. Use one proof directory per run and record its printed path. Finish every run with [Cleanup](#cleanup).

## Explore

In the prepared copy, build a local ZIP. For optional live analysis, first set `AFTERTHOUGHT_VERIFY_ENGINE` to the full external path verified against the [README](../../../README.md). The session starts without an engine.

```powershell
npm.cmd run package
if ($LASTEXITCODE) { throw 'Package failed' }
node .agents/skills/verify-afterthought/explore.mjs
```

Keep the driver terminal alive. With Codex, use `exec_command` with `tty: true` and a short yield. In a new PowerShell session, start from a plain directory and run `Set-Location -LiteralPath '<printed copy path>'` before launching the driver. Passing the bracketed path as `workdir` alone can leave PowerShell in its installation directory. Check `node -p "process.cwd()"` and set any engine variable in that same session. Send one line ending in `\r` through `write_stdin` on the returned session. If output is incomplete, poll with empty input.

The [driver](explore.mjs) extracts the ZIP and launches its sandboxed window with a fresh profile. Inspect the numbered PNG and accessibility snapshot before choosing each action. Use the image for pieces and highlights. The real clock keeps running between observations. Never queue moves, read hidden state, inject actions through IPC or edit storage.

| Input | Effect |
| --- | --- |
| `look` | Capture again without input, including after a transition or timeout. |
| `click <name>` | Copy the full button name from the snapshot without quotes. Use the numbered text file if the terminal wraps it. |
| `click-at <number> <name>` | For duplicate button names, count matches from 1 in snapshot order. For example, `click-at 2 Choose games` uses the return button on Import Games when you opened it from Choose games and the sidebar is visible. |
| `mark <square>` or `arrow <from> <to>` | After **Start**, right-click or right-drag on the board. Repeat the same command to remove that mark or arrow. Any `tap` clears them all. |
| `tap <square>` or `drag <from> <to>` | Use lowercase coordinates. The driver follows the board orientation. White plays from the bottom for White positions. |
| `scrub <from%> <to%>` | After choosing a calculated move, drag between confidence marks, for example `scrub 100% 0%`. Use 0%, 25%, 50%, 75% or 100%. |
| `key <key>` | Send a Playwright key such as Tab, ArrowRight or Escape. |
| `reasoning` or `note <text>` | Toggle the disclosure or fill the open text box. |
| `source <name>` | On Import Games, choose Chess.com, Lichess or PGN files. |
| `username <text>` | Fill the username. **Start import** then contacts the live site, so use it only when the task asks for a live check. |
| `player <name>` | Fill **Your name in the files** for a PGN import. |
| `pgn <full path>` | After `source PGN files` and `player`, answer the native file picker with one synthetic file and start the import. |
| `engine on` or `engine off` | Copy or remove only the temporary engine beside the extracted executable. |
| `reopen` | Close and relaunch with this profile and engine configuration. |
| `quit` | Close the window and end the session. |

For pointer resizing, a piece held past expiry or simulated save failures, use the [scripted window checks](features/window.md#play-and-recover).

Finish with `quit` even after a failed action. Check for exit 0 and removal of the profile and runtime. Never kill processes by name. Keep the numbered action records, images and `session.txt` private in the printed temporary directory. Record surprises with the preceding action and frame. Distinguish driver failures from app behavior. Report only what you tried. Clear `AFTERTHOUGHT_VERIFY_ENGINE` in the shell where you set it. Then run [Cleanup](#cleanup) in the original shell.

## Scripted checks

For the first run, clear any inherited engine setting with `Remove-Item Env:AFTERTHOUGHT_VERIFY_ENGINE -ErrorAction SilentlyContinue`. For the second run, repeat Doctor and Launch in a fresh copy and set `AFTERTHOUGHT_VERIFY_ENGINE` to the full external executable path verified against the [README](../../../README.md). Leave both executable directories free of manual engine copies. The driver places and removes its own copies and strips engine variables from the app environment.

```powershell
$env:AFTERTHOUGHT_SCREENSHOT = Join-Path $proof 'window.png'
npm.cmd run verify
if ($LASTEXITCODE) { throw 'Verification failed' }
```

The [window test](features/window.md) launches the development app and then the extracted executable. Both run from directories named `Afterthought [1] ~`. Each scenario uses a temporary profile and loopback debugging ports. The recovery and import tests reopen the same profile. Import checks use synthetic PGN files and loopback servers. They block TLS in the import worker, so a routing mistake fails instead of reaching a live site.

If a run times out, keep the log and captures. Look for earlier failures and for `Timed out during`, which names each test that was active when time ran out. The source build and source tests share one time limit. The extracted run has its own limit, which also covers the unit tests when no engine is set.

### Evidence

Check both test results, the engine mode printed in each play test and the verified ZIP entry count. Inspect the six opening captures and the playthrough screenshots for readable, unclipped content. Check startup, laptop and desktop for both `window-development-*.png` and `window-packaged-*.png`. The remaining captures come from the extracted app and, with a live engine, also from the development app. Check storage-retry, restored, desktop-failed, review-pawns, review-mates, replay-waiting and replay-line. Check game-practice-* for the white, black, increment and untimed games. Check analysis-moves-* and analysis-ask-* as White and as Black at both sizes, then analysis-sample, analysis-no-engine and analysis-mate. Check bar-1366 and bar-940 for an evaluation bar that fits between the sidebar and the board. Check click-before, click-landed, drag-before and drag-landed for the timed capture. Check desktop-line after selecting a row without analysis. The import captures are import-empty, import-missing-player, import-name, import-partial, import-complete, import-running, import-small, import-background, import-interrupted and import-storage-error. The live run also captures laptop-review, laptop-best, analysis-storage-error and recovered. Check choose, promotion, exhausted, and imported-failed or, with a live engine, imported-review. Inspect the ask-* captures for connection errors, the credit refusal, settings at both sizes, a promotion picker that leaves the whole board visible for each side, a tried move, reply playback, cancellation and the return to review. Check the extracted app's [practice results](features/window.md#practice-positions) in the log. Keep them with `source.txt` and a redacted UTF-8 command log in the proof directory.

Confirm the ZIP contains only the named runtime, licenses, application manifest, compiled bundles including the import worker, preload, HTML with the embedded piece sprite, and CSS.

```powershell
tar.exe -tf dist/Afterthought-win32-x64.zip
Get-FileHash -LiteralPath (Join-Path $PWD.Path 'dist/Afterthought-win32-x64.zip')
```

## Cleanup

The drivers close their own windows and remove their temporary profiles, staging and extraction directories. Never terminate processes by name.

If a command failed or you found a problem, the run failed. Record the failed step, run `Pop-Location` and keep the whole proof directory until that failure is fixed. Rerun with a fresh directory.

After a pass, finish inspecting the evidence and close any other shell in the copy. In a new shell, set `$proof` to the path you recorded for this run. If the job must deliver the ZIP, set `$delivery` to an existing folder outside the temp folder and move the ZIP there first:

```powershell
Move-Item -LiteralPath (Join-Path $proof 'Afterthought [1] ~/dist/Afterthought-win32-x64.zip') -Destination $delivery -ErrorAction Stop
```

Then remove the copy. Never use a wildcard or touch another run's directory.

```powershell
Remove-Item Env:AFTERTHOUGHT_SCREENSHOT, Env:AFTERTHOUGHT_VERIFY_ENGINE -ErrorAction SilentlyContinue
Pop-Location
'Afterthought [1] ~', 'index', 'objects' | ForEach-Object { Remove-Item -LiteralPath (Join-Path $proof $_) -Recurse -Force -ErrorAction Stop }
Get-ChildItem -LiteralPath $proof
```

Only the logs, `source.txt` and screenshots remain until the thread settles. Explore keeps its evidence in its own printed directory.

If this pass proves the fix for your earlier failed run, now set `$proof` to the path you recorded for that run. Run only the `ForEach-Object` line to remove its copy.
