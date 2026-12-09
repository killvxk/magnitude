param([ValidateSet("amd64", "x86", "arm64")][string]$TargetArchitecture = "amd64")
$ErrorActionPreference = 'Stop'
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (-not (Test-Path $vswhere)) { throw 'Visual Studio C++ Build Tools are required.' }
# The ARM64 tools are an optional component; the x86/x64 ones cover both x86 and x64 targets.
$component = if ($TargetArchitecture -eq 'arm64') { 'Microsoft.VisualStudio.Component.VC.Tools.ARM64' } else { 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64' }
$installation = & $vswhere -latest -products '*' -requires $component -property installationPath
if (-not $installation) { throw "No Visual Studio $TargetArchitecture C++ toolchain is installed." }
$devCommand = Join-Path $installation 'Common7\Tools\VsDevCmd.bat'
$compilerEnvironment = & $env:ComSpec /d /s /c "`"$devCommand`" -arch=$TargetArchitecture -host_arch=amd64 >nul && set"
if ($LASTEXITCODE -ne 0) { throw 'Could not initialize the Visual Studio environment.' }
foreach ($line in $compilerEnvironment) {
  $parts = $line -split '=', 2
  if ($parts.Length -eq 2 -and $parts[0]) { [Environment]::SetEnvironmentVariable($parts[0], $parts[1], 'Process') }
}
