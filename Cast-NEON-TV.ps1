param(
    [switch]$Stop,
    [switch]$Discover,
    [string]$Device
)
$ErrorActionPreference = 'Stop'
$node = (Get-Command node.exe -ErrorAction Stop).Source
$arguments = @((Join-Path $PSScriptRoot 'scripts\cast-neon-tv.mjs'))
if ($Stop) { $arguments += '--stop' }
if ($Discover) { $arguments += '--discover' }
if ($Device) { $arguments += @('--device', $Device) }
& $node @arguments
exit $LASTEXITCODE
