$ErrorActionPreference = 'Stop'
$taskName = 'NEON TV Watchdog'
$launchScript = Join-Path $PSScriptRoot 'Launch-NEON-TV.ps1'
if (-not (Test-Path -LiteralPath $launchScript)) { throw "Missing launcher: $launchScript" }

$powerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -NoOpen -Watch' -f $launchScript
$action = New-ScheduledTaskAction -Execute $powerShell -Argument $arguments -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Starts NEON TV quietly and checks its local health endpoint every 90 seconds.' -Force | Out-Null
Write-Host "Installed per-user autostart task '$taskName'. It runs at the next sign-in."
