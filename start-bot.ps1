param(
  [switch]$NoUpdateCheck
)

$ErrorActionPreference = "Stop"
Set-Location -LiteralPath $PSScriptRoot

$Root = $PSScriptRoot
$Log = Join-Path $Root "bot.log"
$TokenFile = Join-Path $Root "data\.discord-token"

function Add-LocalToolsToPath {
  $dirs = @(
    (Join-Path $Root "tools\node"),
    (Join-Path (Join-Path $Root "tools") "ffmpeg\bin"),
    (Join-Path $Root "tools")
  )
  $head = @()
  foreach ($d in $dirs) {
    if (Test-Path -LiteralPath $d -PathType Container) { $head += $d }
  }
  if ($head.Count -eq 0) { return }
  $parts = @($env:Path -split ";" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  $prepend = @()
  foreach ($d in $head) {
    $dup = $false
    foreach ($part in $parts) {
      if ($part.TrimEnd("\") -ieq $d.TrimEnd("\")) { $dup = $true; break }
    }
    if (-not $dup) { $prepend += $d }
  }
  if ($prepend.Count -gt 0) {
    $env:Path = ($prepend + $parts) -join ";"
  }
}
Add-LocalToolsToPath
$script:Stopping = $false
$script:Child = $null
$AuthFailures = 0
$Delay = 3

function Write-SupervisorLog([string]$Message) {
  $stamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss zzz"
  $line = "[supervisor] $stamp $Message"
  Add-Content -LiteralPath $Log -Value $line -Encoding utf8
  Write-Host $line
}

function Read-DiscordToken {
  if (-not (Test-Path -LiteralPath $TokenFile) -or (Get-Item -LiteralPath $TokenFile).Length -le 0) {
    return $null
  }
  $raw = [System.IO.File]::ReadAllText($TokenFile)
  return $raw.Trim()
}

function Stop-ChildProcess {
  $proc = $script:Child
  if ($null -eq $proc) { return }
  try {
    if (-not $proc.HasExited) {
      # Best-effort graceful stop; Node snapshots playback about every 2 seconds.
      $proc.Kill()
      $null = $proc.WaitForExit(8000)
    }
  } catch {
    # Ignore races where the process already exited.
  }
}

# ---------------------------------------------------------------------------
# Updates: check GitHub once at launch, and keep yt-dlp.exe fresh.
# Everything here is best-effort. A failure prints one line and the bot starts anyway.
# ---------------------------------------------------------------------------
$VersionFile = Join-Path $Root ".version-installed"

function Get-DotEnvValue([string]$Name) {
  $fromProcess = [Environment]::GetEnvironmentVariable($Name)
  if (-not [string]::IsNullOrWhiteSpace($fromProcess)) { return $fromProcess.Trim() }
  $f = Join-Path $Root ".env"
  if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { return $null }
  foreach ($line in [System.IO.File]::ReadAllLines($f)) {
    if ($line -match ('^\s*' + [regex]::Escape($Name) + '\s*=\s*(.*)$')) {
      $v = $Matches[1].Trim()
      if ($v.Length -ge 2 -and (($v.StartsWith('"') -and $v.EndsWith('"')) -or ($v.StartsWith("'") -and $v.EndsWith("'")))) {
        $v = $v.Substring(1, $v.Length - 2)
      } else {
        $v = ($v -replace '\s+#.*$', '').Trim()
      }
      return $v
    }
  }
  return $null
}

function Test-SettingOff([string]$Name) {
  $v = Get-DotEnvValue $Name
  if ($null -eq $v) { return $false }
  return ($v -match '^(?i)(off|0|false|no)$')
}

function Write-UpdateLine([string]$Message) {
  Write-Host "[update] $Message"
}

function Initialize-Tls {
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  } catch {}
}

# Returns @{ Repo; Branch } or $null when update.json is missing, unreadable, or still the placeholder.
function Get-UpdateConfig {
  $f = Join-Path $Root "update.json"
  if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { return $null }
  try {
    $j = [System.IO.File]::ReadAllText($f) | ConvertFrom-Json
  } catch {
    return $null
  }
  $repo = ([string]$j.repo).Trim()
  $branch = ([string]$j.branch).Trim()
  if ([string]::IsNullOrWhiteSpace($branch)) { $branch = "main" }
  if ($repo -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') { return $null }
  if ($repo -ieq 'OWNER/REPO') { return $null }
  if ($branch -notmatch '^[A-Za-z0-9_./-]+$') { return $null }
  return @{ Repo = $repo; Branch = $branch }
}

# Asks Y/N without Read-Host so an unattended launch does not hang. No answer means no.
function Read-YesNo([string]$Prompt, [int]$TimeoutSeconds) {
  Write-Host -NoNewline "$Prompt "
  try {
    if ([Console]::IsInputRedirected) { Write-Host ""; return $false }
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
      if ([Console]::KeyAvailable) {
        $key = [Console]::ReadKey($true)
        $ch = [string]$key.KeyChar
        if ($ch -match '^[yY]$') { Write-Host "Y"; return $true }
        if ($ch -match '^[nN]$' -or $key.Key -eq [ConsoleKey]::Enter) { Write-Host "N"; return $false }
      } else {
        Start-Sleep -Milliseconds 100
      }
    }
  } catch {}
  Write-Host ""
  return $false
}

function Get-FileHashOrEmpty([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return "" }
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}

function Install-BotUpdate([string]$Repo, [string]$Sha) {
  $ProgressPreference = "SilentlyContinue"
  $downloads = Join-Path (Join-Path $Root "tools") "downloads"
  $zip = Join-Path $downloads ("update-" + $Sha.Substring(0, 7) + ".zip")
  $stage = Join-Path $downloads "upd"
  New-Item -ItemType Directory -Force -Path $downloads | Out-Null
  if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
  if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }

  Write-UpdateLine "Downloading update..."
  Invoke-WebRequest -Uri "https://codeload.github.com/$Repo/zip/$Sha" -OutFile $zip -UseBasicParsing -TimeoutSec 120 -Headers @{ "User-Agent" = "discord-self-music-bot-updater" }

  $unzipTo = Join-Path $downloads "upd-unzip"
  if (Test-Path -LiteralPath $unzipTo) { Remove-Item -LiteralPath $unzipTo -Recurse -Force }
  Expand-Archive -LiteralPath $zip -DestinationPath $unzipTo -Force
  $inner = @(Get-ChildItem -LiteralPath $unzipTo -Directory)
  if ($inner.Count -ne 1) { throw "The downloaded archive did not look right." }
  # A short folder name keeps node_modules paths under the Windows path limit.
  Move-Item -LiteralPath $inner[0].FullName -Destination $stage
  Remove-Item -LiteralPath $unzipTo -Recurse -Force -ErrorAction SilentlyContinue
  if (-not (Test-Path -LiteralPath (Join-Path $stage "package.json") -PathType Leaf)) {
    throw "The downloaded update has no package.json."
  }

  $pkgChanged = ((Get-FileHashOrEmpty (Join-Path $Root "package.json")) -ne (Get-FileHashOrEmpty (Join-Path $stage "package.json"))) -or
    ((Get-FileHashOrEmpty (Join-Path $Root "package-lock.json")) -ne (Get-FileHashOrEmpty (Join-Path $stage "package-lock.json"))) -or
    (-not (Test-Path -LiteralPath (Join-Path $Root "node_modules") -PathType Container))

  $newModules = $null
  if ($pkgChanged) {
    # Install into the staging folder first. If npm fails, nothing in the bot folder has changed.
    $npm = Get-Command "npm.cmd" -ErrorAction SilentlyContinue
    if (-not $npm) { $npm = Get-Command "npm" -ErrorAction SilentlyContinue }
    if (-not $npm) { throw "npm was not found. Run setup.bat first." }
    $npmArgs = @("ci", "--no-audit", "--no-fund")
    if (-not (Test-Path -LiteralPath (Join-Path $stage "package-lock.json") -PathType Leaf)) {
      $npmArgs = @("install", "--no-audit", "--no-fund")
    }
    Write-UpdateLine "Dependencies changed. Running npm $($npmArgs[0]) (this can take a minute)..."
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    Push-Location -LiteralPath $stage
    try {
      $npmOut = @(& $npm.Source @npmArgs 2>&1 | ForEach-Object { "$_" })
      $npmCode = $LASTEXITCODE
    } finally {
      Pop-Location
      $ErrorActionPreference = $prevEap
    }
    if ($npmCode -ne 0) {
      $tail = ($npmOut | Select-Object -Last 3) -join " "
      throw "npm exited with code $npmCode. $tail"
    }
    $newModules = Join-Path $stage "node_modules"
    if (-not (Test-Path -LiteralPath $newModules -PathType Container)) { throw "npm did not create node_modules." }
  }

  Write-UpdateLine "Installing files..."
  $roboArgs = @(
    $stage, $Root, "/E",
    "/XD", (Join-Path $stage "data"), (Join-Path $stage "tools"), (Join-Path $stage "node_modules"), (Join-Path $stage ".git"),
    "/XF", ".env", "bot.log", "bot.log.*", "*.bak-*", ".version-installed",
    "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/R:2", "/W:1"
  )
  & robocopy.exe @roboArgs | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "Copying files failed (robocopy exit $LASTEXITCODE)." }

  if ($newModules) {
    $liveModules = Join-Path $Root "node_modules"
    $oldModules = Join-Path $Root ("node_modules.bak-" + (Get-Date -Format "yyyyMMddHHmmss"))
    $hadOld = Test-Path -LiteralPath $liveModules
    if ($hadOld) { Move-Item -LiteralPath $liveModules -Destination $oldModules }
    try {
      Move-Item -LiteralPath $newModules -Destination $liveModules
    } catch {
      if ($hadOld -and -not (Test-Path -LiteralPath $liveModules)) { Move-Item -LiteralPath $oldModules -Destination $liveModules }
      throw
    }
    if ($hadOld) { Remove-Item -LiteralPath $oldModules -Recurse -Force -ErrorAction SilentlyContinue }
  }

  [System.IO.File]::WriteAllText($VersionFile, $Sha, (New-Object System.Text.UTF8Encoding $false))
  Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
}

function Invoke-BotUpdateCheck {
  $cfg = Get-UpdateConfig
  if (-not $cfg) {
    Write-UpdateLine "Update check skipped (update.json has no repository set)."
    return
  }
  Initialize-Tls
  $repo = $cfg.Repo
  $branch = $cfg.Branch
  try {
    $headers = @{ "User-Agent" = "discord-self-music-bot-updater"; "Accept" = "application/vnd.github+json" }
    $latest = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/commits/$branch" -Headers $headers -TimeoutSec 10 -UseBasicParsing
  } catch {
    $status = 0
    try { $status = [int]$_.Exception.Response.StatusCode } catch {}
    if ($status -eq 409) {
      Write-UpdateLine "Update check skipped ($repo has no commits yet)."
    } elseif ($status -eq 404) {
      Write-UpdateLine "Update check skipped ($repo/$branch was not found on GitHub)."
    } else {
      Write-UpdateLine "Update check skipped (could not reach GitHub)."
    }
    return
  }
  $sha = ([string]$latest.sha).Trim().ToLowerInvariant()
  if ($sha -notmatch '^[0-9a-f]{40}$') {
    Write-UpdateLine "Update check skipped (GitHub sent an unexpected answer)."
    return
  }
  $installed = ""
  if (Test-Path -LiteralPath $VersionFile -PathType Leaf) {
    $installed = ([System.IO.File]::ReadAllText($VersionFile)).Trim().ToLowerInvariant()
  }
  if ($installed -eq $sha) {
    Write-UpdateLine "Up to date ($($sha.Substring(0, 7)))."
    return
  }

  $message = ([string]$latest.commit.message -split "`n")[0].Trim()
  if ($message.Length -gt 120) { $message = $message.Substring(0, 117) + "..." }
  $when = [string]$latest.commit.committer.date
  try { $when = ([DateTime]$latest.commit.committer.date).ToLocalTime().ToString("yyyy-MM-dd HH:mm") } catch {}
  Write-Host ""
  Write-Host "New version on GitHub: $($sha.Substring(0, 7))  $when"
  Write-Host "  $message"
  $yes = Read-YesNo "An update is available. Install it now? (Y/N)" 60
  if (-not $yes) {
    Write-UpdateLine "Keeping the current version."
    return
  }
  try {
    Install-BotUpdate $repo $sha
    Write-UpdateLine "Updated to $($sha.Substring(0, 7))."
    Write-Host ""
  } catch {
    Write-UpdateLine "Update failed: $($_.Exception.Message)"
    Write-UpdateLine "Starting the version already installed."
    Write-Host ""
  }
}

function Get-YtDlpVersion([string]$Exe) {
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $out = @(& $Exe --version 2>&1 | ForEach-Object { "$_" })
    if ($out.Count -gt 0) { return ([string]$out[0]).Trim() }
  } catch {
  } finally {
    $ErrorActionPreference = $prevEap
  }
  return ""
}

# Keeps the standalone yt-dlp.exe current. YouTube changes often and old builds get blocked.
function Update-YtDlpExe {
  if (Test-SettingOff "YTDLP_AUTO_UPDATE") { return }
  $exe = Join-Path (Join-Path $Root "tools") "yt-dlp.exe"
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { return }
  try {
    $before = Get-YtDlpVersion $exe
    $outFile = Join-Path ([System.IO.Path]::GetTempPath()) ("ytdlp-u-" + [Guid]::NewGuid().ToString("N") + ".out")
    $errFile = $outFile + ".err"
    $p = Start-Process -FilePath $exe -ArgumentList "-U" -NoNewWindow -PassThru -RedirectStandardOutput $outFile -RedirectStandardError $errFile
    if (-not $p.WaitForExit(60000)) {
      try { $p.Kill() } catch {}
    }
    Remove-Item -LiteralPath $outFile, $errFile -Force -ErrorAction SilentlyContinue
    $after = Get-YtDlpVersion $exe
    if ([string]::IsNullOrWhiteSpace($after)) {
      Write-Host "[yt-dlp] Update check skipped."
    } elseif ($before -and $after -ne $before) {
      Write-Host "[yt-dlp] Updated $before -> $after."
    } else {
      Write-Host "[yt-dlp] Version $after."
    }
  } catch {
    Write-Host "[yt-dlp] Update check skipped."
  }
}

$cancelHandler = [System.ConsoleCancelEventHandler]{
  param($sender, $e)
  $e.Cancel = $true
  $script:Stopping = $true
  Write-Host ""
  Write-SupervisorLog "stop requested; signalling bot"
  Stop-ChildProcess
}
[Console]::add_CancelKeyPress($cancelHandler)

try {
  Write-Host "Logging to bot.log. Press Ctrl+C or close this window to stop."
  Write-Host "Stop the cloud copy of this bot before leaving this running, or the two will fight over voice."
  Write-Host ""

  if ($NoUpdateCheck -or (Test-SettingOff "UPDATE_CHECK")) {
    Write-UpdateLine "Update check is off."
  } else {
    Invoke-BotUpdateCheck
  }
  Update-YtDlpExe
  Write-Host ""

  while (-not $script:Stopping) {
    $token = Read-DiscordToken
    if ([string]::IsNullOrWhiteSpace($token)) {
      Write-SupervisorLog "no token in data\.discord-token; stopping"
      exit 78
    }

    $node = Get-Command node -ErrorAction SilentlyContinue
    $nodeExe = $null
    if ($node -and $node.Source) { $nodeExe = $node.Source }
    if (-not $nodeExe) {
      $localNode = Join-Path (Join-Path $Root "tools\node") "node.exe"
      if (Test-Path -LiteralPath $localNode -PathType Leaf) { $nodeExe = $localNode }
    }
    if (-not $nodeExe) {
      Write-SupervisorLog "Node.js was not found. Double-click setup.bat to download a portable copy into tools\node."
      exit 1
    }

    $started = Get-Date
    Write-SupervisorLog "starting bot"

    # Run node in this console. Windows PowerShell 5.1 crashes if .NET output
    # events call back into a script block, so pipe the output instead.
    $env:DISCORD_TOKEN = $token
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    & $nodeExe --import tsx src/index.ts 2>&1 | ForEach-Object {
      $text = if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { "$_" }
      Add-Content -LiteralPath $Log -Value $text -Encoding utf8
      Write-Host $text
    }
    $code = $LASTEXITCODE
    $ErrorActionPreference = $prevEap
    Remove-Item Env:DISCORD_TOKEN -ErrorAction SilentlyContinue

    $ran = [int]((Get-Date) - $started).TotalSeconds
    if ($ran -lt 0) { $ran = 0 }
    Write-SupervisorLog "bot exited code=$code after ${ran}s"
    if ($script:Stopping) { break }

    if ($code -eq 78) {
      $AuthFailures++
      if ($AuthFailures -ge 3) {
        Write-SupervisorLog "token rejected $AuthFailures times in a row; giving up so Discord is not hammered. Put a fresh token in data\.discord-token and run start-bot.bat again"
        exit 78
      }
    } else {
      $AuthFailures = 0
    }

    if ($ran -ge 120) { $Delay = 3 }
    else {
      $Delay = $Delay * 2
      if ($Delay -gt 120) { $Delay = 120 }
    }
    Write-SupervisorLog "restarting in ${Delay}s"
    $slept = 0
    while ($slept -lt $Delay -and -not $script:Stopping) {
      Start-Sleep -Seconds 1
      $slept++
    }
  }

  Write-SupervisorLog "supervisor stopped"
  exit 0
} finally {
  $script:Stopping = $true
  Stop-ChildProcess
  try { [Console]::remove_CancelKeyPress($cancelHandler) } catch {}
}
