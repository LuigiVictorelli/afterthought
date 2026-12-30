# Runs on the PC that has the app, from a session that can show windows. scripts/deploy.mjs prints the command.
param(
  [string]$Shortcut = (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Afterthought.lnk'),
  [string]$Zip,
  [Parameter(Mandatory)][string]$Hash,
  [Parameter(Mandatory)][string]$Commit,
  [scriptblock]$Newest = {
    Invoke-RestMethod https://api.github.com/repos/LuigiVictorelli/afterthought/commits/main -Headers @{ Accept = 'application/vnd.github.sha' }
  },
  # A launch from an agent's shell can hide a broken shortcut, so Explorer opens it.
  [scriptblock]$Open = { explorer.exe $Shortcut }
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# PowerShell 7 passes its own modules on through npm, and Windows PowerShell then misses commands such as Get-FileHash.
$env:PSModulePath = "$PSHOME\Modules"
# Windows PowerShell leaves $PSCommandPath empty inside param.
if (-not $Zip) { $Zip = [IO.Path]::ChangeExtension($PSCommandPath, 'zip') }
$engine = 'stockfish-windows-x86-64-universal.exe'

# A virus scanner can hold a new file for a moment.
function Retry([scriptblock]$Action, [int]$Tries = 10) {
  for ($try = 1; ; $try++) {
    try { return & $Action } catch { if ($try -eq $Tries) { throw } }
    # Ctrl+C ends Start-Sleep with an error, and the undo below must still finish.
    [Threading.Thread]::Sleep(500)
  }
}
function Remove([string]$Path) {
  Retry { if (Test-Path -LiteralPath $Path) { Remove-Item -LiteralPath $Path -Recurse -Force } }
}
# Windows refuses to rename a folder while a program has a file open in it.
function Rename([string]$From, [string]$To) { Retry { [IO.Directory]::Move($From, $To) } }

if (-not (Test-Path -LiteralPath $Shortcut)) { throw "There is no shortcut at $Shortcut" }
$link = (New-Object -ComObject WScript.Shell).CreateShortcut($Shortcut)
$exe = $link.TargetPath
if ((Split-Path $exe -Leaf) -ne 'Afterthought.exe') { throw 'The shortcut does not open Afterthought.exe' }
$app = Split-Path $exe
$data = if ($link.Arguments -match '--user-data-dir=(?:"([^"]+)"|(\S+))') { "$($Matches[1])$($Matches[2])" }
  else { Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'Afterthought' }

# Windows gives no path for a program that is closing, or that runs as an administrator.
function Get-Running {
  Get-Process Afterthought -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -eq $exe -or (-not $_.Path -and -not $_.WaitForExit(1000)) }
}
function Assert-Closed {
  if (Get-Running) { throw 'Afterthought is open. Nothing was changed. Close it and run this again.' }
}

# The app writes its sample database as it opens, and exits if its page cannot load.
function Assert-Opens {
  & $Open
  $limit = (Get-Date).AddSeconds(60)
  while (-not (Test-Path -LiteralPath "$data\drill.sqlite")) {
    if ((Get-Date) -gt $limit) { throw 'The new version did not open' }
    Start-Sleep -Milliseconds 200
  }
  Start-Sleep -Seconds 5
  if (-not (Get-Running)) { throw 'The new version closed right after it opened' }
}

# Only this script makes folders with these names, so a player's own "Afterthought.old" stays.
# The "done" folder exists only once the new version has opened. Until then, a failed or interrupted install is undone.
$done = "$app.deploy-done-$($Hash.Substring(0, 12))"
# Returns true if it undid an install.
function Settle {
  $undone = $false
  $finished = [IO.Directory]::GetDirectories((Split-Path $app), "$(Split-Path $app -Leaf).deploy-done-*")
  if ($finished) {
    Remove "$data.deploy-old"
    foreach ($path in $finished) { Remove $path }
  } else {
    foreach ($path in $app, $data) {
      if (Test-Path -LiteralPath "$path.deploy-old") {
        $undone = $true
        $undo = {
          # Only the new version can run by now, and only because this script opened it.
          Get-Running | Where-Object Path -eq $exe | ForEach-Object { $_.Kill(); [void]$_.WaitForExit(5000) }
          # Windows can delete the folder of a program that is just starting, but never renames it.
          if (Test-Path -LiteralPath $path) { Remove "$path.deploy-new"; [IO.Directory]::Move($path, "$path.deploy-new") }
          [IO.Directory]::Move("$path.deploy-old", $path)
        }
        try { Retry $undo 20 } catch {
          $kept = "$app.deploy-old", "$data.deploy-old" | Where-Object { Test-Path -LiteralPath $_ }
          throw (@("Another program is using $path, so the old version is not fully back yet. Nothing of it is lost. These folders keep the rest:") +
            $kept + 'Do not play yet. Close Afterthought and run the same command again later. It brings back the old version and its games, and installs nothing.') -join "`n"
        }
      }
    }
  }
  Remove "$data.deploy-new"
  Remove "$app.deploy-new"
  $undone
}

function Remove-Each($Paths) {
  foreach ($path in $Paths) { try { Remove $path } catch { $path } }
}
# The new version is in use by now, so nothing here may fail the install or start it again.
function Complete([string]$Message) {
  $Message
  $list = "$done\deploy-sent.txt"
  # Without the list, only this build's own files are sure to be older than the install.
  $names = if (Test-Path -LiteralPath $list) { Get-Content -LiteralPath $list } else { 'zip', 'ps1' | ForEach-Object { [IO.Path]::GetFileName([IO.Path]::ChangeExtension($Zip, $_)) } }
  $sent = @($names | ForEach-Object { Join-Path (Split-Path $Zip) $_ })
  $old = @((Get-ChildItem -LiteralPath $done -Force).FullName) -ne $list
  $left = @(Remove-Each (@("$data.deploy-old") + $old + @($sent -ne $PSCommandPath) -ne $null))
  # The same command needs this script and the "done" folder, so they go last, in this order.
  if (-not $left) { $left = @(Remove-Each ($sent -eq $PSCommandPath)) }
  if (-not $left) {
    # Nothing is left to run again if this fails. The next install deletes the folder.
    Remove-Each $done | ForEach-Object { "Another program is using $_. The next install deletes it." }
  } else {
    'Another program is using these, so they could not be deleted yet:'
    $left
    'Run the same command again later. It only finishes the cleanup.'
  }
}

if (Test-Path -LiteralPath $done) {
  Complete 'This build is already installed.'
  return
}
Assert-Closed
if (Settle) { throw 'An earlier install did not finish, so it was undone. The old version is back with its data. Run the same command again to install.' }
try {
  # Every build that is here by now is deleted at the end. One that arrives later is newer, and stays.
  $sent = (Get-ChildItem -LiteralPath (Split-Path $Zip) | Where-Object Name -match '^Afterthought-[0-9a-f]{12}\.(zip|ps1)$').Name
  if ((Get-FileHash -LiteralPath $Zip).Hash -ne $Hash) { throw 'The ZIP changed on its way here' }
  if ((& $Newest) -ne $Commit) { throw 'This is no longer the newest main. Build it again.' }
  New-Item -ItemType Directory "$app.deploy-new" | Out-Null
  & "$env:SystemRoot\System32\tar.exe" -xf $Zip -C "$app.deploy-new"
  if ($LASTEXITCODE) { throw 'Could not extract the ZIP' }

  $known = @((Get-ChildItem -LiteralPath "$app.deploy-new" -Force).Name) + $engine
  $other = (Get-ChildItem -LiteralPath $app -Force).Name | Where-Object { $_ -notin $known }
  if ($other) { throw "Move these out of the app's folder first, because it is replaced: $($other -join ', ')" }
  if (Test-Path -LiteralPath "$app\$engine") { Copy-Item -LiteralPath "$app\$engine" "$app.deploy-new" }

  Assert-Closed
  if (Test-Path -LiteralPath $data) { Rename $data "$data.deploy-old" }
  Rename $app "$app.deploy-old"
  Rename "$app.deploy-new" $app
  Assert-Opens
  Rename "$app.deploy-old" $done
} finally {
  if (-not (Test-Path -LiteralPath $done)) {
    # After Ctrl+C, only the console itself still takes text.
    try {
      [void](Settle)
      [Console]::Error.WriteLine('Nothing was installed. The old version still opens with its data.')
    } catch {
      [Console]::Error.WriteLine($_.Exception.Message)
      # Ctrl+C alone would report success.
      $Host.SetShouldExit(1)
    }
  }
}
try { Set-Content -LiteralPath "$done\deploy-sent.txt" $sent } catch {}
Complete "Installed and opened $Commit"
