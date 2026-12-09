param(
  [switch]$Yes,
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$Rest
)

$ErrorActionPreference = "Stop"
Set-Location -LiteralPath $PSScriptRoot

$Root = $PSScriptRoot
$Tools = Join-Path $Root "tools"
$Downloads = Join-Path $Tools "downloads"
$script:AutoYes = [bool]$Yes
if ($Rest) {
  foreach ($a in $Rest) {
    if ($a -and ($a -match '^(?i)[-/]y(es)?$')) { $script:AutoYes = $true }
  }
}

$script:Results = New-Object System.Collections.Generic.List[object]

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {}

$ProgressPreference = "SilentlyContinue"

function Write-Info([string]$Message) {
  Write-Host $Message
}

function Add-Result([string]$Name, [string]$Status, [string]$Detail) {
  $script:Results.Add([pscustomobject]@{ Name = $Name; Status = $Status; Detail = $Detail })
}

function Confirm-Action([string]$Question) {
  if ($script:AutoYes) { return $true }
  $reply = Read-Host "$Question (Y/N)"
  if ($reply -match '^(?i)y') { return $true }
  return $false
}

function Test-IsDirectory([string]$Path) {
  return (Test-Path -LiteralPath $Path -PathType Container)
}

function Ensure-Directory([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) {
    New-Item -ItemType Directory -Path $Path -Force | Out-Null
  }
}

function Refresh-SessionPath {
  $dirs = New-Object System.Collections.Generic.List[string]
  foreach ($scope in @("Machine", "User")) {
    try {
      $value = [Environment]::GetEnvironmentVariable("Path", $scope)
    } catch {
      $value = $null
    }
    if ($value) {
      foreach ($part in ($value -split ";")) {
        $trim = $part.Trim()
        if ($trim) { [void]$dirs.Add($trim) }
      }
    }
  }
  $known = @(
    (Join-Path $env:ProgramFiles "nodejs"),
    (Join-Path ${env:ProgramFiles(x86)} "nodejs"),
    (Join-Path $env:LOCALAPPDATA "Programs\nodejs"),
    (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links"),
    (Join-Path $Tools "node"),
    (Join-Path (Join-Path $Tools "ffmpeg") "bin"),
    $Tools
  )
  foreach ($d in $known) {
    if ($d) { [void]$dirs.Add($d) }
  }
  $seen = @{}
  $ordered = New-Object System.Collections.Generic.List[string]
  # Local tools first so portable copies win over system ones.
  foreach ($d in @(
      (Join-Path $Tools "node"),
      (Join-Path (Join-Path $Tools "ffmpeg") "bin"),
      $Tools
    )) {
    if (Test-IsDirectory $d) {
      $key = $d.TrimEnd("\").ToLowerInvariant()
      if (-not $seen.ContainsKey($key)) {
        $seen[$key] = $true
        [void]$ordered.Add($d)
      }
    }
  }
  foreach ($d in $dirs) {
    $key = $d.TrimEnd("\").ToLowerInvariant()
    if (-not $seen.ContainsKey($key)) {
      $seen[$key] = $true
      [void]$ordered.Add($d)
    }
  }
  $env:Path = [string]::Join(";", $ordered)
}

function Get-CpuArch {
  $a = $env:PROCESSOR_ARCHITECTURE
  if ($a -eq "ARM64") { return "arm64" }
  return "x64"
}

function Get-CommandPath([string]$Name) {
  $cmd = Get-Command $Name -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  return $null
}

function Find-OnPathOrKnown([string[]]$FileNames, [string[]]$ExtraDirs) {
  $dirs = New-Object System.Collections.Generic.List[string]
  foreach ($part in ($env:Path -split ";")) {
    $trim = $part.Trim()
    if ($trim) { [void]$dirs.Add($trim) }
  }
  if ($ExtraDirs) {
    foreach ($d in $ExtraDirs) { if ($d) { [void]$dirs.Add($d) } }
  }
  foreach ($d in $dirs) {
    foreach ($n in $FileNames) {
      $candidate = Join-Path $d $n
      if (Test-Path -LiteralPath $candidate -PathType Leaf) {
        return (Get-Item -LiteralPath $candidate).FullName
      }
    }
  }
  return $null
}

function Get-NodeMajor([string]$NodeExe) {
  if (-not $NodeExe -or -not (Test-Path -LiteralPath $NodeExe)) { return 0 }
  try {
    $output = & $NodeExe -v 2>$null
    if ($output -match "v?(\d+)") { return [int]$Matches[1] }
  } catch {}
  return 0
}

function Get-LocalNode {
  $p = Join-Path (Join-Path $Tools "node") "node.exe"
  if (Test-Path -LiteralPath $p -PathType Leaf) { return $p }
  return $null
}

function Get-SystemNode {
  $extra = @(
    (Join-Path $env:ProgramFiles "nodejs"),
    (Join-Path ${env:ProgramFiles(x86)} "nodejs"),
    (Join-Path $env:LOCALAPPDATA "Programs\nodejs")
  )
  return Find-OnPathOrKnown @("node.exe") $extra
}

function Get-ExeVersionLine([string]$Exe, [string[]]$Args) {
  try {
    $out = & $Exe @Args 2>&1 | Select-Object -First 3
    $text = ($out | Out-String).Trim()
    if ($text.Length -gt 80) { $text = $text.Substring(0, 80) }
    return $text
  } catch {
    return ""
  }
}

function Get-CachedFile([string]$Url, [string]$DestPath) {
  if (Test-Path -LiteralPath $DestPath -PathType Leaf) {
    if ((Get-Item -LiteralPath $DestPath).Length -gt 0) {
      Write-Info "Using cached download: $DestPath"
      return $true
    }
    Remove-Item -LiteralPath $DestPath -Force
  }
  Ensure-Directory (Split-Path -Parent $DestPath)
  $partial = "$DestPath.partial"
  if (Test-Path -LiteralPath $partial) { Remove-Item -LiteralPath $partial -Force }
  Write-Info "Downloading $Url"
  $wc = New-Object System.Net.WebClient
  $wc.Headers.Add("User-Agent", "DiscordSelfMusicBot-setup")
  try {
    $wc.DownloadFile($Url, $partial)
  } finally {
    $wc.Dispose()
  }
  if (-not (Test-Path -LiteralPath $partial) -or (Get-Item -LiteralPath $partial).Length -le 0) {
    throw "Download failed or was empty: $Url"
  }
  Move-Item -LiteralPath $partial -Destination $DestPath -Force
  return $true
}

function Get-LatestNodeLtsZipUrl {
  $wc = New-Object System.Net.WebClient
  $wc.Headers.Add("User-Agent", "DiscordSelfMusicBot-setup")
  try {
    $json = $wc.DownloadString("https://nodejs.org/dist/index.json")
  } finally {
    $wc.Dispose()
  }
  $releases = $json | ConvertFrom-Json
  $arch = Get-CpuArch
  $zipTag = "win-$arch-zip"
  foreach ($rel in $releases) {
    $isLts = $false
    if ($rel.lts -and ($rel.lts -is [string] -or $rel.lts -eq $true)) { $isLts = $true }
    if (-not $isLts) { continue }
    $ver = [string]$rel.version
    if ($ver -notmatch "v?(\d+)") { continue }
    $major = [int]$Matches[1]
    if ($major -lt 22) { continue }
    $hasZip = $false
    if ($rel.files) {
      foreach ($f in $rel.files) {
        if ($f -eq $zipTag) { $hasZip = $true; break }
      }
    }
    if (-not $hasZip) { continue }
    $file = "node-$ver-win-$arch.zip"
    $url = "https://nodejs.org/dist/$ver/$file"
    return @{ Url = $url; File = $file; Version = $ver }
  }
  throw "Could not find a Node.js LTS (22+) Windows zip on nodejs.org."
}

function Install-PortableNode {
  $info = Get-LatestNodeLtsZipUrl
  Ensure-Directory $Downloads
  $zipPath = Join-Path $Downloads $info.File
  Get-CachedFile $info.Url $zipPath | Out-Null
  $extract = Join-Path $Downloads "node-extract"
  if (Test-Path -LiteralPath $extract) { Remove-Item -LiteralPath $extract -Recurse -Force }
  Ensure-Directory $extract
  Write-Info "Extracting Node.js $($info.Version) into tools\node"
  Expand-Archive -LiteralPath $zipPath -DestinationPath $extract -Force
  $nodeExe = Get-ChildItem -LiteralPath $extract -Recurse -Filter "node.exe" | Select-Object -First 1
  if (-not $nodeExe) { throw "The Node.js zip did not contain node.exe." }
  $sourceDir = $nodeExe.Directory.FullName
  $destDir = Join-Path $Tools "node"
  Ensure-Directory $destDir
  # Replace contents so tools\node\node.exe is a stable path.
  Get-ChildItem -LiteralPath $destDir -Force | Remove-Item -Recurse -Force
  foreach ($item in (Get-ChildItem -LiteralPath $sourceDir -Force)) {
    Copy-Item -LiteralPath $item.FullName -Destination (Join-Path $destDir $item.Name) -Recurse -Force
  }
  Remove-Item -LiteralPath $extract -Recurse -Force
  $installed = Join-Path $destDir "node.exe"
  if (-not (Test-Path -LiteralPath $installed)) { throw "Node.js extract finished but tools\node\node.exe is missing." }
  Refresh-SessionPath
  return $installed
}

function Find-LocalFfmpeg {
  $bin = Join-Path (Join-Path $Tools "ffmpeg") "bin"
  $ffmpeg = Join-Path $bin "ffmpeg.exe"
  $ffprobe = Join-Path $bin "ffprobe.exe"
  $ffmpegOk = Test-Path -LiteralPath $ffmpeg -PathType Leaf
  $ffprobeOk = Test-Path -LiteralPath $ffprobe -PathType Leaf
  return @{
    Bin = $bin
    Ffmpeg = $(if ($ffmpegOk) { $ffmpeg } else { $null })
    Ffprobe = $(if ($ffprobeOk) { $ffprobe } else { $null })
  }
}

function Install-PortableFfmpeg {
  Ensure-Directory $Downloads
  $arch = Get-CpuArch
  $candidates = @()
  if ($arch -eq "arm64") {
    $candidates += @{ Url = "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-winarm64-gpl.zip"; File = "ffmpeg-master-latest-winarm64-gpl.zip" }
    $candidates += @{ Url = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"; File = "ffmpeg-release-essentials.zip" }
  } else {
    $candidates += @{ Url = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"; File = "ffmpeg-release-essentials.zip" }
    $candidates += @{ Url = "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip"; File = "ffmpeg-master-latest-win64-gpl.zip" }
  }
  $zipPath = $null
  $lastError = $null
  foreach ($c in $candidates) {
    try {
      $dest = Join-Path $Downloads $c.File
      Get-CachedFile $c.Url $dest | Out-Null
      $zipPath = $dest
      break
    } catch {
      $lastError = $_
      Write-Info "Download failed: $($c.Url)"
    }
  }
  if (-not $zipPath) {
    if ($lastError) { throw $lastError }
    throw "Could not download an ffmpeg build."
  }
  $extract = Join-Path $Downloads "ffmpeg-extract"
  if (Test-Path -LiteralPath $extract) { Remove-Item -LiteralPath $extract -Recurse -Force }
  Ensure-Directory $extract
  Write-Info "Extracting ffmpeg into tools\ffmpeg\bin"
  Expand-Archive -LiteralPath $zipPath -DestinationPath $extract -Force
  $ffmpegExe = Get-ChildItem -LiteralPath $extract -Recurse -Filter "ffmpeg.exe" | Select-Object -First 1
  if (-not $ffmpegExe) { throw "The ffmpeg zip did not contain ffmpeg.exe." }
  $sourceBin = $ffmpegExe.Directory.FullName
  $destBin = Join-Path (Join-Path $Tools "ffmpeg") "bin"
  Ensure-Directory $destBin
  foreach ($name in @("ffmpeg.exe", "ffprobe.exe", "ffplay.exe")) {
    $src = Join-Path $sourceBin $name
    if (Test-Path -LiteralPath $src) {
      Copy-Item -LiteralPath $src -Destination (Join-Path $destBin $name) -Force
    }
  }
  Remove-Item -LiteralPath $extract -Recurse -Force
  $ffmpegDest = Join-Path $destBin "ffmpeg.exe"
  $ffprobeDest = Join-Path $destBin "ffprobe.exe"
  if (-not (Test-Path -LiteralPath $ffmpegDest) -or -not (Test-Path -LiteralPath $ffprobeDest)) {
    throw "ffmpeg extract finished but tools\ffmpeg\bin is missing ffmpeg.exe or ffprobe.exe."
  }
  Refresh-SessionPath
  return $destBin
}

function Get-LocalYtDlp {
  $p = Join-Path $Tools "yt-dlp.exe"
  if (Test-Path -LiteralPath $p -PathType Leaf) { return $p }
  return $null
}

function Install-PortableYtDlp {
  Ensure-Directory $Tools
  $dest = Join-Path $Tools "yt-dlp.exe"
  $cached = Join-Path $Downloads "yt-dlp.exe"
  Ensure-Directory $Downloads
  Get-CachedFile "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe" $cached | Out-Null
  Copy-Item -LiteralPath $cached -Destination $dest -Force
  Refresh-SessionPath
  return $dest
}

function Test-NodeModulesFresh {
  $lock = Join-Path $Root "package-lock.json"
  $nm = Join-Path $Root "node_modules"
  $installed = Join-Path $nm ".package-lock.json"
  if (-not (Test-Path -LiteralPath $lock)) { return $false }
  if (-not (Test-Path -LiteralPath $nm -PathType Container)) { return $false }
  if (-not (Test-Path -LiteralPath $installed)) { return $false }
  if ((Get-Item -LiteralPath $lock).LastWriteTimeUtc -gt (Get-Item -LiteralPath $installed).LastWriteTimeUtc) {
    return $false
  }
  return $true
}

function Get-NpmCmd {
  $local = Join-Path (Join-Path $Tools "node") "npm.cmd"
  if (Test-Path -LiteralPath $local) { return $local }
  $cmd = Get-Command "npm.cmd" -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  $cmd = Get-Command "npm" -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  return $null
}

function Invoke-Npm([string]$NpmCmd, [string]$NpmArgs) {
  Write-Info "Running $NpmCmd $NpmArgs"
  $p = Start-Process -FilePath "cmd.exe" -ArgumentList @("/c", "`"$NpmCmd`" $NpmArgs") -WorkingDirectory $Root -NoNewWindow -Wait -PassThru
  return $p.ExitCode
}

function RelPath([string]$Path) {
  if (-not $Path) { return "" }
  if ($Path.StartsWith($Root, [System.StringComparison]::OrdinalIgnoreCase)) {
    $rel = $Path.Substring($Root.Length).TrimStart("\")
    return $rel
  }
  return $Path
}

# --- checks ---
Write-Host "============================================"
Write-Host " Discord Self Music Bot - setup"
Write-Host "============================================"
Write-Host ""
Write-Host "This installer puts Node.js, ffmpeg, and yt-dlp in the tools folder"
Write-Host "inside this directory. It does not need admin rights and does not"
Write-Host "change system-wide installs."
Write-Host ""

Refresh-SessionPath

# Node.js
$localNode = Get-LocalNode
$localMajor = Get-NodeMajor $localNode
if ($localNode -and $localMajor -ge 22) {
  $ver = & $localNode -v 2>$null
  Add-Result "Node.js" "OK" ("{0} {1}" -f (RelPath $localNode), $ver)
} else {
  $systemNode = Get-SystemNode
  $systemMajor = 0
  if ($systemNode -and $systemNode -ne $localNode) { $systemMajor = Get-NodeMajor $systemNode }
  $hasSystem = ($systemMajor -ge 22)
  if ($hasSystem) {
    $ver = & $systemNode -v 2>$null
    $q = "Node.js $ver is on PATH, but a portable copy is not in tools\node. Download a local copy so this folder is self-contained?"
  } else {
    $q = "Node.js 22 or newer was not found. Download a portable Node.js LTS into tools\node now?"
  }
  $did = $false
  if (Confirm-Action $q) {
    try {
      $installed = Install-PortableNode
      $ver = & $installed -v 2>$null
      Add-Result "Node.js" "INSTALLED" ("{0} {1}" -f (RelPath $installed), $ver)
      $did = $true
    } catch {
      Write-Info "Node.js download failed: $($_.Exception.Message)"
      if ($hasSystem) {
        Add-Result "Node.js" "OK" ("download failed; using PATH {0} {1}" -f $systemNode, (& $systemNode -v 2>$null))
        $did = $true
      } else {
        Add-Result "Node.js" "MISSING" $_.Exception.Message
        $did = $true
      }
    }
  }
  if (-not $did) {
    if ($hasSystem) {
      Add-Result "Node.js" "OK" ("system PATH {0} {1}" -f $systemNode, (& $systemNode -v 2>$null))
    } else {
      Add-Result "Node.js" "MISSING" "Not installed. Re-run setup.bat and choose Y to download it."
    }
  }
}

Refresh-SessionPath

# ffmpeg + ffprobe
$localAv = Find-LocalFfmpeg
$systemFfmpeg = Find-OnPathOrKnown @("ffmpeg.exe") $null
$systemFfprobe = Find-OnPathOrKnown @("ffprobe.exe") $null
# Do not treat the just-found local paths as "system" if they are under tools\
if ($systemFfmpeg -and $systemFfmpeg.StartsWith($Tools, [System.StringComparison]::OrdinalIgnoreCase)) { $systemFfmpeg = $null }
if ($systemFfprobe -and $systemFfprobe.StartsWith($Tools, [System.StringComparison]::OrdinalIgnoreCase)) { $systemFfprobe = $null }

if ($localAv.Ffmpeg -and $localAv.Ffprobe) {
  Add-Result "ffmpeg" "OK" (RelPath $localAv.Ffmpeg)
  Add-Result "ffprobe" "OK" (RelPath $localAv.Ffprobe)
} else {
  $hasSystemAv = ($systemFfmpeg -and $systemFfprobe)
  if ($hasSystemAv) {
    $q = "ffmpeg and ffprobe are on PATH, but not in tools\ffmpeg\bin. Download a portable copy so this folder is self-contained?"
  } else {
    $q = "ffmpeg and ffprobe were not found. Download a portable copy into tools\ffmpeg\bin now?"
  }
  $did = $false
  if (Confirm-Action $q) {
    try {
      $bin = Install-PortableFfmpeg
      Add-Result "ffmpeg" "INSTALLED" (RelPath (Join-Path $bin "ffmpeg.exe"))
      Add-Result "ffprobe" "INSTALLED" (RelPath (Join-Path $bin "ffprobe.exe"))
      $did = $true
    } catch {
      Write-Info "ffmpeg download failed: $($_.Exception.Message)"
      if ($hasSystemAv) {
        Add-Result "ffmpeg" "OK" ("download failed; using PATH {0}" -f $systemFfmpeg)
        Add-Result "ffprobe" "OK" ("download failed; using PATH {0}" -f $systemFfprobe)
        $did = $true
      } else {
        Add-Result "ffmpeg" "MISSING" $_.Exception.Message
        Add-Result "ffprobe" "MISSING" "Needs ffmpeg. Re-run setup.bat to download it."
        $did = $true
      }
    }
  }
  if (-not $did) {
    if ($hasSystemAv) {
      Add-Result "ffmpeg" "OK" ("system PATH {0}" -f $systemFfmpeg)
      Add-Result "ffprobe" "OK" ("system PATH {0}" -f $systemFfprobe)
    } else {
      Add-Result "ffmpeg" "MISSING" "Not installed. Re-run setup.bat and choose Y to download it."
      Add-Result "ffprobe" "MISSING" "Not installed. Re-run setup.bat and choose Y to download it."
    }
  }
}

Refresh-SessionPath

# yt-dlp
$localYt = Get-LocalYtDlp
if ($localYt) {
  Add-Result "yt-dlp" "OK" (RelPath $localYt)
} else {
  $systemYt = Find-OnPathOrKnown @("yt-dlp.exe", "yt-dlp") $null
  if ($systemYt -and $systemYt.StartsWith($Tools, [System.StringComparison]::OrdinalIgnoreCase)) { $systemYt = $null }
  $hasSystemYt = [bool]$systemYt
  if ($hasSystemYt) {
    $q = "yt-dlp is on PATH, but not in tools\. Download a portable copy so this folder is self-contained?"
  } else {
    $q = "yt-dlp was not found. Download yt-dlp.exe into tools\ now?"
  }
  $did = $false
  if (Confirm-Action $q) {
    try {
      $installed = Install-PortableYtDlp
      Add-Result "yt-dlp" "INSTALLED" (RelPath $installed)
      $did = $true
    } catch {
      Write-Info "yt-dlp download failed: $($_.Exception.Message)"
      if ($hasSystemYt) {
        Add-Result "yt-dlp" "OK" ("download failed; using PATH {0}" -f $systemYt)
        $did = $true
      } else {
        Add-Result "yt-dlp" "MISSING" $_.Exception.Message
        $did = $true
      }
    }
  }
  if (-not $did) {
    if ($hasSystemYt) {
      Add-Result "yt-dlp" "OK" ("system PATH {0}" -f $systemYt)
    } else {
      Add-Result "yt-dlp" "MISSING" "Not installed. Re-run setup.bat and choose Y to download it."
    }
  }
}

Refresh-SessionPath

# npm packages
$nodeReady = $false
$nodeNow = Get-LocalNode
if (-not $nodeNow) {
  $sys = Get-SystemNode
  if ((Get-NodeMajor $sys) -ge 22) { $nodeNow = $sys }
}
if ($nodeNow -and (Get-NodeMajor $nodeNow) -ge 22) { $nodeReady = $true }

if (-not $nodeReady) {
  Add-Result "npm packages" "MISSING" "Node.js is required before npm ci can run."
} elseif (Test-NodeModulesFresh) {
  Add-Result "npm packages" "OK" "node_modules matches package-lock.json"
} else {
  if (Confirm-Action "JavaScript dependencies are missing or out of date. Run npm ci now?") {
    $npm = Get-NpmCmd
    if (-not $npm) {
      Add-Result "npm packages" "MISSING" "npm was not found next to Node.js."
    } else {
      $code = Invoke-Npm $npm "ci"
      if ($code -ne 0) {
        Write-Info "npm ci failed (exit $code). Trying npm install..."
        $code = Invoke-Npm $npm "install"
      }
      if ($code -eq 0) {
        Add-Result "npm packages" "INSTALLED" "npm finished in this folder"
      } else {
        Add-Result "npm packages" "MISSING" "npm failed with exit code $code"
      }
    }
  } else {
    Add-Result "npm packages" "MISSING" "Skipped. Re-run setup.bat to install them."
  }
}

# Version marker for start-bot's update check. Only written when the commit can be
# worked out for sure (a GitHub zip folder named Repo-<sha>, or a git clone). Otherwise
# it is left alone, and the first start-bot offers the latest version.
function Get-InstalledSha {
  $name = Split-Path -Leaf $Root
  if ($name -match '(?i)-([0-9a-f]{40})$') { return $Matches[1].ToLowerInvariant() }
  $gitDir = Join-Path $Root ".git"
  $headFile = Join-Path $gitDir "HEAD"
  if (-not (Test-Path -LiteralPath $headFile -PathType Leaf)) { return $null }
  $head = ([System.IO.File]::ReadAllText($headFile)).Trim()
  if ($head -match '^[0-9a-fA-F]{40}$') { return $head.ToLowerInvariant() }
  if ($head -notmatch '^ref:\s*(.+)$') { return $null }
  $ref = $Matches[1].Trim()
  $refFile = Join-Path $gitDir ($ref -replace '/', '\')
  if (Test-Path -LiteralPath $refFile -PathType Leaf) {
    $v = ([System.IO.File]::ReadAllText($refFile)).Trim()
    if ($v -match '^[0-9a-fA-F]{40}$') { return $v.ToLowerInvariant() }
  }
  $packed = Join-Path $gitDir "packed-refs"
  if (Test-Path -LiteralPath $packed -PathType Leaf) {
    foreach ($line in [System.IO.File]::ReadAllLines($packed)) {
      if ($line -match ('^([0-9a-fA-F]{40})\s+' + [regex]::Escape($ref) + '$')) { return $Matches[1].ToLowerInvariant() }
    }
  }
  return $null
}

$versionPath = Join-Path $Root ".version-installed"
if (-not (Test-Path -LiteralPath $versionPath -PathType Leaf)) {
  $sha = $null
  try { $sha = Get-InstalledSha } catch {}
  if ($sha) {
    $utf8NoBom = New-Object System.Text.UTF8Encoding $false
    [System.IO.File]::WriteAllText($versionPath, $sha, $utf8NoBom)
    Add-Result "Version" "OK" ("GitHub commit " + $sha.Substring(0, 7))
  }
}

# .env
$envPath = Join-Path $Root ".env"
$examplePath = Join-Path $Root ".env.example"
if (Test-Path -LiteralPath $envPath -PathType Leaf) {
  Add-Result ".env" "OK" "present"
} elseif (Test-Path -LiteralPath $examplePath -PathType Leaf) {
  Copy-Item -LiteralPath $examplePath -Destination $envPath
  Add-Result ".env" "CREATED" "Copied from .env.example. Add SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET if you want Spotify lookup."
  Write-Info "Created .env from .env.example. Fill in Spotify keys if you want Liked Songs / Spotify search."
} else {
  Add-Result ".env" "MISSING" ".env and .env.example were not found."
}

# Discord token
$tokenPath = Join-Path (Join-Path $Root "data") ".discord-token"
function Test-TokenFile {
  if (-not (Test-Path -LiteralPath $tokenPath -PathType Leaf)) { return $false }
  $text = [System.IO.File]::ReadAllText($tokenPath).Trim()
  return -not [string]::IsNullOrWhiteSpace($text)
}

if (Test-TokenFile) {
  Add-Result "Discord token" "OK" "data\.discord-token is present"
} elseif ($script:AutoYes) {
  Add-Result "Discord token" "MISSING" "data\.discord-token is missing. Re-run setup.bat (without /y) to paste it, or save the token in that file."
} else {
  Write-Host ""
  Write-Host "A Discord user token is required. It will not be shown on screen."
  Write-Host "Paste it below, then press Enter."
  $secure = Read-Host "Token" -AsSecureString
  $plain = $null
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try {
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  } finally {
    if ($bstr -ne [IntPtr]::Zero) {
      [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
  }
  if ($plain) { $plain = $plain.Trim() }
  if ([string]::IsNullOrWhiteSpace($plain)) {
    Add-Result "Discord token" "MISSING" "No token was entered."
  } else {
    Ensure-Directory (Join-Path $Root "data")
    $utf8 = New-Object System.Text.UTF8Encoding $false
    [System.IO.File]::WriteAllText($tokenPath, $plain, $utf8)
    $plain = $null
    $secure = $null
    Add-Result "Discord token" "CREATED" "Saved to data\.discord-token"
  }
}

Write-Host ""
Write-Host "============================================"
Write-Host " Setup summary"
Write-Host "============================================"
foreach ($row in $script:Results) {
  $name = $row.Name.PadRight(16)
  $status = $row.Status.PadRight(10)
  Write-Host ("  {0} {1} {2}" -f $name, $status, $row.Detail)
}
Write-Host ""
Write-Host "IMPORTANT: Stop the copy running on the cloud computer before you"
Write-Host "start this one. The same Discord account in two places at once will"
Write-Host "fight over the voice connection."
Write-Host ""

$missing = @($script:Results | Where-Object { $_.Status -eq "MISSING" })
$criticalNames = @("Node.js", "npm packages", "Discord token")
$criticalMissing = @($missing | Where-Object { $criticalNames -contains $_.Name })
$mediaMissing = @($missing | Where-Object { @("ffmpeg", "ffprobe", "yt-dlp") -contains $_.Name })

$start = $false
if ($criticalMissing.Count -gt 0) {
  Write-Host "Setup is not complete. Fix the MISSING items above and run setup.bat again."
} else {
  if ($mediaMissing.Count -gt 0) {
    Write-Host "The bot can start, but audio will fail until ffmpeg/ffprobe/yt-dlp are installed."
  }
  if (Confirm-Action "Start the bot now?") {
    $start = $true
  }
}

if ($start) {
  $startBot = Join-Path $Root "start-bot.bat"
  Write-Info "Launching start-bot.bat in a new window."
  Start-Process -FilePath $startBot -WorkingDirectory $Root
}

if (-not $script:AutoYes) {
  Write-Host ""
  Write-Host "Press Enter to close."
  $null = Read-Host
}

if ($criticalMissing.Count -gt 0) { exit 1 }
if ($missing.Count -gt 0 -and $script:AutoYes) { exit 1 }
exit 0
