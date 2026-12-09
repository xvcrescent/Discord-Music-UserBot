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

$SoloistZipUrl = "https://soloist-builds.spotifycdn.com/soloist_release_windows_x86_64.zip"
$SoloistDir = Join-Path $Tools "soloist"
$SoloistExe = Join-Path $SoloistDir "soloist.exe"
$CaptureExe = Join-Path $Tools "soloist-capture.exe"
$CaptureSource = Join-Path (Join-Path $Root "native") "SoloistCapture.cs"
# Soloist builds stop working 90 days after they are built. Fetch a new one well before that.
$SoloistRefreshDays = 60

function Get-SoloistBuildDate([string]$Exe) {
  $ErrorActionPreference = "Continue"
  if (-not (Test-Path -LiteralPath $Exe -PathType Leaf)) { return $null }
  try {
    $text = (& $Exe --version 2>&1 | Out-String)
    if ($text -match '\((\d{8})\)') {
      return [datetime]::ParseExact($Matches[1], "yyyyMMdd", [System.Globalization.CultureInfo]::InvariantCulture)
    }
  } catch {}
  return $null
}

function Get-SoloistVersionText([string]$Exe) {
  $ErrorActionPreference = "Continue"
  try {
    $text = (& $Exe --version 2>&1 | Select-Object -First 1 | Out-String).Trim()
    if ($text -match '^(soloist \S+)') { return $Matches[1] }
    return $text
  } catch {
    return ""
  }
}

function Stop-FolderProcess([string]$Name, [string]$Under) {
  try {
    $procs = @(Get-Process -Name $Name -ErrorAction SilentlyContinue)
    foreach ($p in $procs) {
      $path = $null
      try { $path = $p.Path } catch {}
      if ($path -and $path.StartsWith($Under, [System.StringComparison]::OrdinalIgnoreCase)) {
        Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
      }
    }
  } catch {}
}

function Install-Soloist {
  # Always fetched from Spotify's own download link. The binary is not shipped in this repo.
  Ensure-Directory $Downloads
  $zipPath = Join-Path $Downloads "soloist_release_windows_x86_64.zip"
  if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
  Get-CachedFile $SoloistZipUrl $zipPath | Out-Null
  $extract = Join-Path $Downloads "soloist-extract"
  if (Test-Path -LiteralPath $extract) { Remove-Item -LiteralPath $extract -Recurse -Force }
  Ensure-Directory $extract
  Write-Info "Extracting Spotify Soloist into tools\soloist"
  Expand-Archive -LiteralPath $zipPath -DestinationPath $extract -Force
  $exe = Get-ChildItem -LiteralPath $extract -Recurse -Filter "soloist.exe" | Select-Object -First 1
  if (-not $exe) { throw "The Soloist zip did not contain soloist.exe." }
  Stop-FolderProcess "soloist" $Tools
  Stop-FolderProcess "soloist-capture" $Tools
  Ensure-Directory $SoloistDir
  foreach ($item in (Get-ChildItem -LiteralPath $exe.Directory.FullName -Force)) {
    Copy-Item -LiteralPath $item.FullName -Destination (Join-Path $SoloistDir $item.Name) -Recurse -Force
  }
  Remove-Item -LiteralPath $extract -Recurse -Force
  Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
  if (-not (Test-Path -LiteralPath $SoloistExe -PathType Leaf)) { throw "Soloist extract finished but tools\soloist\soloist.exe is missing." }
  return $SoloistExe
}

function Get-CscPath {
  $candidates = @(
    (Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"),
    (Join-Path $env:WINDIR "Microsoft.NET\Framework\v4.0.30319\csc.exe")
  )
  foreach ($c in $candidates) {
    if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) { return $c }
  }
  return $null
}

function Build-CaptureHelper {
  $csc = Get-CscPath
  if (-not $csc) { throw "The C# compiler that comes with Windows (.NET Framework 4) was not found." }
  if (-not (Test-Path -LiteralPath $CaptureSource -PathType Leaf)) { throw "native\SoloistCapture.cs is missing." }
  Ensure-Directory $Tools
  Stop-FolderProcess "soloist-capture" $Tools
  $platform = "/platform:x64"
  if ($csc -notmatch 'Framework64') { $platform = "/platform:anycpu" }
  Write-Info "Building tools\soloist-capture.exe with $csc"
  $ErrorActionPreference = "Continue"
  $output = & $csc /nologo /optimize+ $platform "/out:$CaptureExe" $CaptureSource 2>&1
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $CaptureExe -PathType Leaf)) {
    $text = ($output | Out-String).Trim()
    if ($text.Length -gt 400) { $text = $text.Substring(0, 400) }
    throw "Building the capture helper failed: $text"
  }
  return $CaptureExe
}

function Test-CaptureHelperFresh {
  if (-not (Test-Path -LiteralPath $CaptureExe -PathType Leaf)) { return $false }
  if (-not (Test-Path -LiteralPath $CaptureSource -PathType Leaf)) { return $true }
  return ((Get-Item -LiteralPath $CaptureExe).LastWriteTimeUtc -ge (Get-Item -LiteralPath $CaptureSource).LastWriteTimeUtc)
}

function Invoke-CaptureSelfTest {
  $ErrorActionPreference = "Continue"
  $text = ""
  $code = 1
  try {
    $text = (& $CaptureExe --self-test 2>&1 | Out-String).Trim()
    $code = $LASTEXITCODE
  } catch {
    $text = $_.Exception.Message
  }
  return @{ Code = $code; Text = $text }
}

function Read-EnvValue([string]$Path, [string]$Name) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return "" }
  foreach ($line in [System.IO.File]::ReadAllLines($Path)) {
    if ($line -match ('^\s*' + [regex]::Escape($Name) + '\s*=(.*)$')) {
      return $Matches[1].Trim().Trim('"').Trim("'")
    }
  }
  return ""
}

function Set-EnvValue([string]$Path, [string]$Name, [string]$Value) {
  $lines = New-Object System.Collections.Generic.List[string]
  $found = $false
  if (Test-Path -LiteralPath $Path -PathType Leaf) {
    foreach ($line in [System.IO.File]::ReadAllLines($Path)) {
      if ($line -match ('^\s*' + [regex]::Escape($Name) + '\s*=')) {
        if (-not $found) { [void]$lines.Add("$Name=$Value") }
        $found = $true
      } else {
        [void]$lines.Add($line)
      }
    }
  }
  if (-not $found) { [void]$lines.Add("$Name=$Value") }
  $utf8 = New-Object System.Text.UTF8Encoding $false
  [System.IO.File]::WriteAllText($Path, ([string]::Join("`r`n", $lines) + "`r`n"), $utf8)
}

function Read-SecretLine([string]$Prompt) {
  $secure = Read-Host $Prompt -AsSecureString
  $plain = $null
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try {
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  } finally {
    if ($bstr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
  }
  if ($plain) { $plain = $plain.Trim() }
  return $plain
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
Write-Host "This installer puts Node.js and Spotify Soloist (Spotify's official"
Write-Host "Spotify Connect player) in the tools folder inside this directory, and"
Write-Host "builds a small audio capture helper. It does not need admin rights and"
Write-Host "does not change system-wide installs."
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

# Spotify Soloist
$soloistDate = Get-SoloistBuildDate $SoloistExe
$soloistAge = $null
if ($soloistDate) { $soloistAge = [int]((Get-Date).Date - $soloistDate.Date).TotalDays }
if ($soloistDate -and $soloistAge -lt $SoloistRefreshDays) {
  Add-Result "Soloist" "OK" ("{0} {1} (built {2:yyyy-MM-dd})" -f (RelPath $SoloistExe), (Get-SoloistVersionText $SoloistExe), $soloistDate)
} else {
  if (-not (Test-Path -LiteralPath $SoloistExe -PathType Leaf)) {
    $q = "Spotify Soloist was not found. Download it from Spotify (soloist-builds.spotifycdn.com) into tools\soloist now?"
  } elseif ($soloistDate) {
    $q = "Your Spotify Soloist build is $soloistAge days old (builds stop working after 90 days). Download the newest build now?"
  } else {
    $q = "tools\soloist\soloist.exe did not report a build date (it may have expired). Download the newest build now?"
  }
  if (Confirm-Action $q) {
    try {
      $installed = Install-Soloist
      $newDate = Get-SoloistBuildDate $installed
      $detail = "{0} {1}" -f (RelPath $installed), (Get-SoloistVersionText $installed)
      if ($newDate) { $detail = "{0} (built {1:yyyy-MM-dd})" -f $detail, $newDate }
      Add-Result "Soloist" "INSTALLED" $detail
    } catch {
      Write-Info "Soloist download failed: $($_.Exception.Message)"
      if (Test-Path -LiteralPath $SoloistExe -PathType Leaf) {
        Add-Result "Soloist" "OLD" "Download failed; keeping the current build. Close the bot and run setup.bat again."
      } else {
        Add-Result "Soloist" "MISSING" $_.Exception.Message
      }
    }
  } elseif (Test-Path -LiteralPath $SoloistExe -PathType Leaf) {
    Add-Result "Soloist" "OLD" "Kept the current build. Run setup.bat again before it expires."
  } else {
    Add-Result "Soloist" "MISSING" "Not installed. Re-run setup.bat and choose Y to download it."
  }
}

# Audio capture helper (sends only Soloist's sound to Discord)
$winBuild = 0
try { $winBuild = [Environment]::OSVersion.Version.Build } catch {}
if ($winBuild -gt 0 -and $winBuild -lt 19041) {
  Add-Result "Audio capture" "MISSING" "Windows 10 version 2004 (build 19041) or newer is required. This PC is build $winBuild."
} else {
  $built = $false
  if (Test-CaptureHelperFresh) {
    $built = $true
  } else {
    try {
      Build-CaptureHelper | Out-Null
      $built = $true
    } catch {
      Add-Result "Audio capture" "MISSING" $_.Exception.Message
    }
  }
  if ($built) {
    $selfTest = Invoke-CaptureSelfTest
    $testOut = [string]$selfTest.Text
    if ($selfTest.Code -eq 0) {
      Add-Result "Audio capture" "OK" (RelPath $CaptureExe)
    } else {
      if ($testOut.Length -gt 200) { $testOut = $testOut.Substring(0, 200) }
      Add-Result "Audio capture" "MISSING" ("Self-test failed: " + $testOut)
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
  Add-Result ".env" "CREATED" "Copied from .env.example. SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET are optional (search by name, Liked Songs)."
  Write-Info "Created .env from .env.example."
} else {
  Add-Result ".env" "MISSING" ".env and .env.example were not found."
}

# Spotify Soloist API key (never shown on screen or written anywhere except .env)
if (Test-Path -LiteralPath $envPath -PathType Leaf) {
  $soloistKey = Read-EnvValue $envPath "SPOTIFY_SOLOIST_API_KEY"
  if ($soloistKey) {
    Add-Result "Soloist key" "OK" "SPOTIFY_SOLOIST_API_KEY is set in .env"
  } elseif ($script:AutoYes) {
    Add-Result "Soloist key" "MISSING" "Put your key in .env as SPOTIFY_SOLOIST_API_KEY=, or re-run setup.bat (without /y) to paste it."
  } else {
    Write-Host ""
    Write-Host "A Spotify Soloist API key is required (it starts with spak_). Create one in the"
    Write-Host "Spotify for Developers dashboard with your Premium account. It will not be shown on screen."
    $plainKey = Read-SecretLine "Soloist API key"
    if ([string]::IsNullOrWhiteSpace($plainKey)) {
      Add-Result "Soloist key" "MISSING" "No key was entered."
    } else {
      if (-not $plainKey.StartsWith("spak_")) { Write-Info "That key does not start with spak_. Saving it anyway." }
      Set-EnvValue $envPath "SPOTIFY_SOLOIST_API_KEY" $plainKey
      $plainKey = $null
      Add-Result "Soloist key" "CREATED" "Saved to .env"
    }
  }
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
$mediaMissing = @($missing | Where-Object { @("Soloist", "Soloist key", "Audio capture") -contains $_.Name })

$start = $false
if ($criticalMissing.Count -gt 0) {
  Write-Host "Setup is not complete. Fix the MISSING items above and run setup.bat again."
} else {
  if ($mediaMissing.Count -gt 0) {
    Write-Host "The bot can start, but Spotify playback will not work until Soloist, the Soloist key,"
    Write-Host "and the audio capture helper are all OK."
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
