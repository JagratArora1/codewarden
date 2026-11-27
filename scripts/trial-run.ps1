# Starts the trial's receiver, relay and worker as hidden background processes, so an
# unattended trial doesn't depend on three open terminals (D76). Run `npm run trial:start`
# first; this waits up to 10 minutes for Temporal, then starts whatever isn't running yet.
# Logs append to .codewarden/trial-logs/<name>.log (gitignored). Check with `npm run trial:health`.
$root = Split-Path -Parent $PSScriptRoot
$logs = Join-Path $root '.codewarden\trial-logs'
New-Item -ItemType Directory -Force $logs | Out-Null

for ($i = 0; $i -lt 60; $i++) {
  try {
    $client = New-Object Net.Sockets.TcpClient('127.0.0.1', 7233)
    $client.Close()
    break
  } catch {
    Start-Sleep -Seconds 10
  }
}

$parts = @(
  @{ Name = 'receiver'; Script = 'dev:receiver'; Pattern = 'local\.ts' },
  @{ Name = 'relay'; Script = 'dev:webhooks'; Pattern = 'forward-webhooks' },
  @{ Name = 'worker'; Script = 'dev:worker'; Pattern = 'worker[\/]src[\/]main' }
)
$node = Get-CimInstance Win32_Process -Filter "Name='node.exe'"
foreach ($part in $parts) {
  if ($node | Where-Object { $_.CommandLine -match $part.Pattern }) {
    Write-Output "$($part.Name): already running"
    continue
  }
  $log = Join-Path $logs "$($part.Name).log"
  Start-Process cmd.exe -WindowStyle Hidden -WorkingDirectory $root `
    -ArgumentList '/c', "npm run $($part.Script) >> `"$log`" 2>&1"
  Write-Output "$($part.Name): started (log: .codewarden\trial-logs\$($part.Name).log)"
}
