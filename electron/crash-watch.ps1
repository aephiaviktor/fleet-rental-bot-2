# Independent of the extracted Electron directory, which the portable launcher removes.
$ErrorActionPreference = 'Stop'
function Write-RecoveryLog($Message) {
  try { [IO.File]::AppendAllText($env:FR_LOG, [DateTime]::UtcNow.ToString('o') + " pid=$env:FR_MAIN $Message`n") } catch {}
}
function Test-CurrentRun {
  return ([IO.File]::Exists($env:FR_MARKER) -and [IO.File]::ReadAllText($env:FR_MARKER) -ceq $env:FR_TOKEN)
}
try {
  $main = Get-Process -Id ([int]$env:FR_MAIN) -ErrorAction SilentlyContinue
  $wrapper = Get-Process -Id ([int]$env:FR_WRAPPER) -ErrorAction SilentlyContinue
  Write-RecoveryLog 'watching'
  if ($main) { $main.WaitForExit() }
  if (!(Test-CurrentRun)) { return }
  Write-RecoveryLog 'unexpected-exit'
  if ($wrapper -and !$wrapper.HasExited -and $wrapper.Path -eq $env:FR_EXE) {
    if (!$wrapper.WaitForExit(60000)) { Write-RecoveryLog 'wrapper-still-running'; return }
  }
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $recent = @($env:FR_HISTORY -split ',' | Where-Object { $_ -match '^\d{13}$' -and [long]$_ -gt ($now - 600000) })
  if ($recent.Count -ge 3) { Write-RecoveryLog 'restart-limit'; return }
  $delay = @(5, 15, 30)[$recent.Count]
  Write-RecoveryLog "restart-in=${delay}s"
  Start-Sleep -Seconds $delay
  if (!(Test-CurrentRun) -or ![IO.File]::Exists($env:FR_EXE)) { return }
  $recent += [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $arguments = @('--instance', $env:FR_INSTANCE, ('--recoveries=' + ($recent -join ',')))
  $exe = $env:FR_EXE
  Start-Process -FilePath $exe -WorkingDirectory ([IO.Path]::GetDirectoryName($exe)) -ArgumentList $arguments
} catch {
  Write-RecoveryLog ('watcher-error line=' + $_.InvocationInfo.ScriptLineNumber)
  exit 1
}
