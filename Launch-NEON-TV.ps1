param(
    [switch]$NoOpen,
    [switch]$Watch
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$config = Get-Content -LiteralPath (Join-Path $root 'config.json') -Raw | ConvertFrom-Json
$port = [int]$config.port
$url = "http://127.0.0.1:$port"
$data = Join-Path $root 'data'
$logs = Join-Path $data 'logs'
$lockFile = Join-Path $data 'neon.lock'
$pidFile = Join-Path $data 'server.pid'
$serverFile = Join-Path $root 'server.mjs'
$watchLog = Join-Path $logs 'watchdog.log'

New-Item -ItemType Directory -Path $logs -Force | Out-Null

function Write-WatchLog([string]$message) {
    $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message
    Add-Content -LiteralPath $watchLog -Value $line -Encoding UTF8
}

function Get-PortOwner {
    try {
        $listener = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction Stop |
            Where-Object { $_.LocalAddress -eq '127.0.0.1' -or $_.LocalAddress -eq '0.0.0.0' } |
            Select-Object -First 1
        if ($listener) { return [int]$listener.OwningProcess }
    } catch { }
    try {
        foreach ($line in (& netstat.exe -ano -p tcp 2>$null)) {
            if ($line -match '^\s*TCP\s+\S+:([0-9]+)\s+\S+\s+LISTENING\s+([0-9]+)\s*$' -and [int]$Matches[1] -eq $port) {
                return [int]$Matches[2]
            }
        }
    } catch { }
    return $null
}

function Get-ProcessDetails([int]$processId) {
    try { return Get-CimInstance Win32_Process -Filter "ProcessId = $processId" -ErrorAction Stop } catch { return $null }
}

function Test-OwnedServer([int]$processId) {
    if (-not (Test-Path -LiteralPath $pidFile)) { return $false }
    $savedPid = 0
    if (-not [int]::TryParse((Get-Content -LiteralPath $pidFile -Raw).Trim(), [ref]$savedPid) -or $savedPid -ne $processId) { return $false }
    $process = Get-ProcessDetails $processId
    if (-not $process -or -not $process.CommandLine) { return $false }
    return $process.CommandLine.IndexOf($serverFile, [StringComparison]::OrdinalIgnoreCase) -ge 0
}

function Get-LockOwner {
    if (-not (Test-Path -LiteralPath $lockFile)) { return $null }
    try {
        $lock = Get-Content -LiteralPath $lockFile -Raw | ConvertFrom-Json
        $ownerPid = [int]$lock.pid
        if ($ownerPid -le 0) { return [pscustomobject]@{ Pid = 0; Alive = $true; Valid = $false } }
        $process = Get-ProcessDetails $ownerPid
        return [pscustomobject]@{ Pid = $ownerPid; Alive = [bool]$process; Valid = $true }
    } catch {
        # A partial or unreadable lock may belong to a process currently writing it.
        return [pscustomobject]@{ Pid = 0; Alive = $true; Valid = $false }
    }
}

function Test-Healthy {
    $owner = Get-PortOwner
    if ($owner -and -not (Test-OwnedServer $owner)) { return $false }
    try {
        $health = Invoke-RestMethod -Uri ($url + '/api/health') -TimeoutSec 5
        return [bool]($health.version -match '^\d+\.\d+\.' -and $null -ne $health.status)
    } catch { return $false }
}

function Start-Server {
    $portOwner = Get-PortOwner
    if ($portOwner) {
        if (Test-OwnedServer $portOwner) {
            if (Test-Healthy) { return }
            if ($Watch) { Write-WatchLog "Owned server PID $portOwner is unresponsive; watchdog will wait for two failed checks before restart."; return }
            throw "This checkout's server PID $portOwner is unresponsive; restart it through the watchdog after two failed checks."
        }
        throw "Port $port is owned by another process (PID $portOwner); leaving it untouched."
    }

    $lockOwner = Get-LockOwner
    if ($lockOwner -and ($lockOwner.Alive -or -not $lockOwner.Valid)) {
        throw "NEON TV lock is held or unreadable (PID $($lockOwner.Pid)); leaving its process and state untouched."
    }

    $node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
    if (-not $node) { throw 'Node.js 20 or newer is required.' }
    $major = & $node -p 'parseInt(process.versions.node)'
    if ([int]$major -lt 20) { throw 'Node.js 20 or newer is required.' }

    $previousPidFile = $env:NEON_PID_FILE
    $env:NEON_PID_FILE = $pidFile
    try {
        Start-Process -FilePath $node -ArgumentList @('"' + $serverFile + '"') -WorkingDirectory $root -WindowStyle Hidden `
            -RedirectStandardOutput (Join-Path $logs 'launcher-out.log') -RedirectStandardError (Join-Path $logs 'launcher-error.log') | Out-Null
    } finally {
        if ($null -eq $previousPidFile) { Remove-Item Env:\NEON_PID_FILE -ErrorAction SilentlyContinue }
        else { $env:NEON_PID_FILE = $previousPidFile }
    }

    for ($i = 0; $i -lt 60; $i++) {
        if (Test-Healthy) { Write-WatchLog 'Server started and health endpoint responded.'; return }
        $owner = Get-PortOwner
        if ($owner -and -not (Test-OwnedServer $owner)) { throw "Port $port changed owner during startup (PID $owner); leaving it untouched." }
        Start-Sleep -Milliseconds 250
    }
    throw ('Could not start NEON TV. See ' + (Join-Path $logs 'launcher-error.log'))
}

function Restart-OwnedServer {
    $portOwner = Get-PortOwner
    if ($portOwner -and -not (Test-OwnedServer $portOwner)) {
        Write-WatchLog "Restart skipped: port $port belongs to PID $portOwner outside this checkout."
        return $false
    }

    $lockOwner = Get-LockOwner
    if ($lockOwner -and $lockOwner.Alive) {
        if (-not (Test-OwnedServer $lockOwner.Pid)) {
            Write-WatchLog "Restart skipped: data/neon.lock belongs to PID $($lockOwner.Pid) outside this checkout."
            return $false
        }
        if ($portOwner -and $portOwner -ne $lockOwner.Pid) {
            Write-WatchLog "Restart skipped: listener PID $portOwner and lock PID $($lockOwner.Pid) do not match."
            return $false
        }
        Stop-Process -Id $lockOwner.Pid -ErrorAction Stop
        for ($i = 0; $i -lt 40; $i++) {
            if (-not (Get-ProcessDetails $lockOwner.Pid)) { break }
            Start-Sleep -Milliseconds 250
        }
    } elseif ($lockOwner -and -not $lockOwner.Valid) {
        Write-WatchLog 'Restart skipped: data/neon.lock is unreadable.'
        return $false
    } elseif ($portOwner) {
        Write-WatchLog "Restart skipped: PID $portOwner is not proven to be this checkout's server."
        return $false
    }

    try { Start-Server; Write-WatchLog 'Unresponsive server restarted after two failed checks.'; return $true }
    catch { Write-WatchLog ('Restart failed safely: ' + $_.Exception.Message); return $false }
}

try {
    $existingOwner = Get-PortOwner
    if ($existingOwner -and -not (Test-OwnedServer $existingOwner)) {
        if ($Watch) {
            Write-WatchLog "Watchdog is idle: port $port belongs to PID $existingOwner outside this checkout."
        } else {
            throw "Port $port is owned by another process (PID $existingOwner); leaving it untouched."
        }
    } elseif (-not (Test-Healthy)) {
        Start-Server
    }
} catch {
    Write-WatchLog ('Launch failed safely: ' + $_.Exception.Message)
    if (-not $Watch) { throw }
}

if (-not $NoOpen) { Start-Process $url }
if (-not $Watch) { Write-Host ('NEON TV is running: ' + $url) }

if ($Watch) {
    Write-WatchLog 'Watchdog started; checking health every 90 seconds.'
    $failures = 0
    while ($true) {
        Start-Sleep -Seconds 90
        if (Test-Healthy) {
            if ($failures -gt 0) { Write-WatchLog 'Health recovered.' }
            $failures = 0
            continue
        }
        $failures++
        Write-WatchLog "Health check failed ($failures/2)."
        if ($failures -ge 2) {
            [void](Restart-OwnedServer)
            $failures = 0
        }
    }
}
