$ErrorActionPreference='Stop'
try {
  & (Join-Path $PSScriptRoot 'Launch-NEON-TV.ps1')
} catch {
  Add-Type -AssemblyName System.Windows.Forms
  [Windows.Forms.MessageBox]::Show($_.Exception.Message,'NEON TV',[Windows.Forms.MessageBoxButtons]::OK,[Windows.Forms.MessageBoxIcon]::Error) | Out-Null
  exit 1
}
