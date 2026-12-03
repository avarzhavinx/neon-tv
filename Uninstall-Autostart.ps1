$ErrorActionPreference = 'Stop'
$taskName = 'NEON TV Watchdog'
$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if (-not $task) {
    Write-Host "Per-user autostart task '$taskName' is not installed."
    exit 0
}

if ($task.State -eq 'Running') {
    Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
}
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
Write-Host "Removed per-user autostart task '$taskName'."
