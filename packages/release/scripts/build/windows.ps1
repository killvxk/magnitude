param(
  [Parameter(Mandatory = $true)][string]$CatalogDirectory,
  [Parameter(Mandatory = $true)][string]$OutputDirectory,
  [ValidateSet("x64", "arm64")][string]$Architecture = "x64",
  # Link a target this host cannot execute; the archives are checked by layout and PE metadata only.
  [switch]$Cross
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

. (Join-Path $PSScriptRoot 'windows-engine-toolchain.ps1') -Architecture $Architecture
$env:PATH = "${env:ProgramFiles(x86)}\NSIS;$env:PATH"
foreach ($tool in @('cmake.exe', 'ninja.exe', 'makensis.exe', 'pwsh.exe', 'node.exe', 'bun.exe', 'cargo.exe')) {
  Get-Command $tool -ErrorAction Stop | Out-Null
}

# Node-API headers are a workspace dependency; the matching Windows import library
# is a build input, never an installed application dependency.
$inputDirectory = Join-Path ([IO.Path]::GetTempPath()) ('magnitude-windows-build-' + [guid]::NewGuid())
New-Item -ItemType Directory $inputDirectory | Out-Null
$previousLibrary = $env:MAGNITUDE_NODE_LIBRARY
$previousIdentity = $env:MAGNITUDE_ICN_IDENTITY_JSON
$previousArchitecture = $env:MAGNITUDE_NATIVE_ARCH
try {
  if ($env:MAGNITUDE_WINDOWS_DISTRIBUTION -eq 'artifact-signing') {
    . (Join-Path $PSScriptRoot 'windows-signing-setup.ps1') -Directory $inputDirectory
  }
  $nodeVersion = (& node.exe -p process.versions.node).Trim()
  if ($LASTEXITCODE -ne 0) { throw 'Could not determine the Node build version.' }
  $nodeBase = "https://nodejs.org/download/release/v$nodeVersion"
  $library = Join-Path $inputDirectory 'node.lib'
  Invoke-WebRequest -UseBasicParsing "$nodeBase/win-$Architecture/node.lib" -OutFile $library
  $checksums = (Invoke-WebRequest -UseBasicParsing "$nodeBase/SHASUMS256.txt").Content
  $checksum = [regex]::Match($checksums, "(?m)^([a-f0-9]{64})\s+win-$Architecture/node\.lib\r?$")
  if (!$checksum.Success -or (Get-FileHash $library -Algorithm SHA256).Hash.ToLowerInvariant() -ne $checksum.Groups[1].Value) {
    throw 'Node import library integrity check failed.'
  }
  $env:MAGNITUDE_NODE_LIBRARY = $library
  $env:MAGNITUDE_NATIVE_ARCH = $Architecture
  $crossFlags = @()
  if ($Cross) {
    # This host's own build of the same source reports the identity fields that only a running
    # executable knows; the engine build identity is re-derived from the target's build outputs.
    $projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../../..'))
    & cargo.exe build --manifest-path (Join-Path $projectRoot 'inference/Cargo.toml') --release --locked -p magnitude-service-server --bin magnitude-inference
    if ($LASTEXITCODE -ne 0) { throw "Identity probe build failed with exit $LASTEXITCODE." }
    $identity = & (Join-Path $projectRoot 'inference/target/release/magnitude-inference.exe') version --json
    if ($LASTEXITCODE -ne 0 -or -not $identity) { throw 'The identity probe reported no identity.' }
    $identityPath = Join-Path $inputDirectory 'identity.json'
    [IO.File]::WriteAllText($identityPath, ($identity -join "`n"), [Text.UTF8Encoding]::new($false))
    $env:MAGNITUDE_ICN_IDENTITY_JSON = $identityPath
    $crossFlags = @('--cross')
  }
  if (Get-Command sccache -ErrorAction SilentlyContinue) {
    try { & sccache --start-server } catch {}
  }
  & bun.exe (Join-Path $PSScriptRoot 'host.ts') "windows-$Architecture-msvc" $CatalogDirectory $OutputDirectory @crossFlags
  if ($LASTEXITCODE -ne 0) { throw "Windows host build failed with exit $LASTEXITCODE." }
} finally {
  if (Get-Command sccache -ErrorAction SilentlyContinue) {
    try { & sccache --show-stats } catch {}
  }
  $env:MAGNITUDE_NODE_LIBRARY = $previousLibrary
  $env:MAGNITUDE_ICN_IDENTITY_JSON = $previousIdentity
  $env:MAGNITUDE_NATIVE_ARCH = $previousArchitecture
  Remove-Item -LiteralPath $inputDirectory -Recurse -Force
}
