# Fetch official llama.cpp Windows x64 CPU prebuilds for Murmur polish.
#
# Produces:  .sidecars/bin/llama-server.exe  (+ required DLLs)
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts/sidecars/fetch-llama-win.ps1
#
# Override tag: $env:LLAMA_TAG = 'b10278'

$ErrorActionPreference = 'Stop'

$LlamaTag = if ($env:LLAMA_TAG) { $env:LLAMA_TAG } else { 'b10276' }
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$OutDir = if ($env:OUT_DIR) { $env:OUT_DIR } else { Join-Path $RepoRoot '.sidecars\bin' }
$WorkDir = if ($env:WORK_DIR) { $env:WORK_DIR } else { Join-Path $RepoRoot '.sidecars\cache' }

$ZipName = "llama-$LlamaTag-bin-win-cpu-x64.zip"
$Url = "https://github.com/ggml-org/llama.cpp/releases/download/$LlamaTag/$ZipName"
$ZipPath = Join-Path $WorkDir $ZipName
$ExtractDir = Join-Path $WorkDir "llama-bin-win-cpu-x64-$LlamaTag"

function Write-Log([string]$Message) {
  Write-Host "[fetch-llama-win] $Message"
}

Write-Log "llama.cpp $LlamaTag -> $OutDir"
New-Item -ItemType Directory -Force -Path $WorkDir | Out-Null
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

if (-not (Test-Path $ZipPath)) {
  Write-Log "downloading $Url"
  try {
    Invoke-WebRequest -Uri $Url -OutFile $ZipPath -UseBasicParsing
  } catch {
    Write-Log "download failed for $Url - try a newer LLAMA_TAG from github.com/ggml-org/llama.cpp/releases"
    throw
  }
} else {
  Write-Log "using cached $ZipPath"
}

# Integrity (audit #41). The digest GitHub publishes for the release asset,
# pinned per tag: `gh api repos/ggml-org/llama.cpp/releases/tags/<tag>` →
# assets[].digest. A tag with no pin needs LLAMA_SHA256 set explicitly, so a
# release can never ship an archive nobody checked. Matches PINS in
# apps/desktop/src/main/engines/install-sidecar.ts.
$KnownDigests = @{ 'b10276' = 'b1db7fc5b3d2728dcead5b792b0565da045dec688df81c9272ce5aef5f55a3e8' }
$Expected = if ($env:LLAMA_SHA256) { $env:LLAMA_SHA256 } else { $KnownDigests[$LlamaTag] }
if (-not $Expected) {
  throw "no SHA-256 pinned for llama.cpp $LlamaTag - set LLAMA_SHA256 to the asset digest"
}
$Actual = (Get-FileHash -Algorithm SHA256 -Path $ZipPath).Hash.ToLowerInvariant()
if ($Actual -ne $Expected.ToLowerInvariant()) {
  Remove-Item -Force $ZipPath
  throw "checksum mismatch for $ZipName : expected $Expected, got $Actual"
}
Write-Log "sha256 ok: $Actual"

if (Test-Path $ExtractDir) {
  Remove-Item -Recurse -Force $ExtractDir
}
Expand-Archive -Path $ZipPath -DestinationPath $ExtractDir -Force

$ServerSrc = Get-ChildItem -Path $ExtractDir -Filter 'llama-server.exe' -Recurse -File | Select-Object -First 1
if (-not $ServerSrc) {
  $ServerSrc = Get-ChildItem -Path $ExtractDir -Filter 'server.exe' -Recurse -File | Select-Object -First 1
}
if (-not $ServerSrc) {
  throw "llama-server.exe not found under $ExtractDir"
}

$ServerDir = $ServerSrc.DirectoryName
Copy-Item -Force $ServerSrc.FullName (Join-Path $OutDir 'llama-server.exe')
Write-Log "installed llama-server.exe"

Get-ChildItem -Path $ServerDir -Filter '*.dll' -File | ForEach-Object {
  Copy-Item -Force $_.FullName (Join-Path $OutDir $_.Name)
  Write-Log "installed $($_.Name)"
}

$Server = Join-Path $OutDir 'llama-server.exe'
if (-not (Test-Path $Server)) {
  throw "install failed: $Server missing"
}

Write-Log "ok: $Server"
Write-Host $Server
