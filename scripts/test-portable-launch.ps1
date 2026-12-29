param([Parameter(Mandatory)][string]$Version)

$ErrorActionPreference = 'Stop'
$exe = (Resolve-Path -LiteralPath "release/Fleet-Rental-Bot-2-$Version-portable.exe").Path
$tempRoot = (node -p "require('node:os').tmpdir()").Trim()
$root = Join-Path $tempRoot ('fleet-rental-bot-2-update-test-' + [guid]::NewGuid().ToString('N'))
$launches = @()
$checkRecovery = $env:GITHUB_ACTIONS -eq 'true'
$instanceRoot = Join-Path $env:APPDATA 'fleet-rental-bot-2/instances'

try {
  # Both instances use the same TEMP and build, like separate faction installations on one PC.
  foreach ($instance in @('MUD', 'ONI')) {
    $directory = Join-Path $root $instance
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
    $copy = Join-Path $directory (Split-Path -Leaf $exe)
    Copy-Item -LiteralPath $exe -Destination $copy
    $markerDir = Join-Path $directory 'fleet-rental-bot-2-update-test'
    New-Item -ItemType Directory -Path $markerDir | Out-Null
    $marker = Join-Path $markerDir 'ready.json'
    $token = [guid]::NewGuid().ToString()
    $process = Start-Process -FilePath $copy -ArgumentList @('--instance', $instance, '--update-ready-file', ('"' + $marker + '"'), '--update-token', $token) -PassThru
    $launches += @{ Instance = $instance; Process = $process; Marker = $marker; Token = $token }
  }

  $deadline = [DateTime]::UtcNow.AddMinutes(3)
  foreach ($launch in $launches) {
    $ready = $null
    while (!$ready) {
      if ($launch.Process.HasExited) { throw "$($launch.Instance) exited before its window loaded." }
      if ([DateTime]::UtcNow -ge $deadline) { throw "$($launch.Instance) did not confirm readiness." }
      if (Test-Path -LiteralPath $launch.Marker) {
        try { $ready = Get-Content -LiteralPath $launch.Marker -Raw | ConvertFrom-Json } catch {}
        if ($ready) { break }
      }
      Start-Sleep -Milliseconds 500
    }
    if ($ready.token -ne $launch.Token -or $ready.version -ne $Version -or $ready.instance -ne $launch.Instance) {
      throw "Unexpected readiness marker for $($launch.Instance)."
    }
  }

  $directories = foreach ($launch in $launches) {
    if ($launch.Process.HasExited) { throw "$($launch.Instance) exited while the other instance was starting." }
    $filter = "ParentProcessId = $($launch.Process.Id) AND Name = 'Fleet Rental Bot 2.exe'"
    $app = Get-CimInstance Win32_Process -Filter $filter
    if (!$app.ExecutablePath -or @($app).Count -ne 1) { throw "Could not locate the running $($launch.Instance) executable." }
    $launch.MainId = $app.ProcessId
    Split-Path -Parent $app.ExecutablePath
  }
  if (@($directories | Sort-Object -Unique).Count -ne $launches.Count) { throw 'Portable instances share an extraction directory.' }
  foreach ($dir in $directories) {
    $relative = [IO.Path]::GetRelativePath($tempRoot, $dir)
    if ($relative.StartsWith('..') -or [IO.Path]::IsPathRooted($relative)) { throw 'Portable files were extracted outside the temporary directory.' }
  }
  Write-Host "Verified simultaneous MUD and ONI startup with separate extraction directories for v$Version."
  if ($checkRecovery) {
    $mud = $launches[0]
    $oni = $launches[1]
    $oniExe = $oni.Process.Path
    $log = Join-Path $instanceRoot 'ONI/crash-recovery.log'
    function Wait-Watcher([int]$MainId) {
      $until = [DateTime]::UtcNow.AddSeconds(30)
      while ([DateTime]::UtcNow -lt $until) {
        if ((Test-Path -LiteralPath $log) -and (Select-String -LiteralPath $log -SimpleMatch "pid=$MainId watching" -Quiet)) { return }
        Start-Sleep -Milliseconds 500
      }
      Write-Host "Checking $log"
      Get-Content -LiteralPath $log -ErrorAction SilentlyContinue | Out-Host
      Get-ChildItem -LiteralPath (Split-Path $log) -Filter 'crash-*' -ErrorAction SilentlyContinue | Select-Object Name, Length | Out-Host
      throw "Missing ONI watcher for $MainId"
    }
    Wait-Watcher $oni.MainId
    Stop-Process -Id $oni.MainId -Force
    $deadline = [DateTime]::UtcNow.AddMinutes(2)
    do {
      Start-Sleep -Seconds 1
      $newWrapper = Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($oniExe)) -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $oniExe -and $_.Id -ne $oni.Process.Id } | Select-Object -First 1
      if ($newWrapper) {
        $restarted = Get-CimInstance Win32_Process -Filter "ParentProcessId = $($newWrapper.Id) AND Name = 'Fleet Rental Bot 2.exe'"
        if ($restarted) { break }
      }
    } while ([DateTime]::UtcNow -lt $deadline)
    if (!$restarted -or $restarted.CommandLine -notmatch '--instance ONI --recoveries=\d+' -or $restarted.CommandLine -match '--update-') {
      Get-Content -LiteralPath $log | Out-Host
      throw 'ONI did not recover independently.'
    }
    Wait-Watcher $restarted.ProcessId
    if ($mud.Process.HasExited -or !(Get-Process -Id $mud.MainId -ErrorAction SilentlyContinue)) { throw 'MUD was interrupted.' }
    Write-Host 'Verified automatic ONI portable recovery with MUD uninterrupted.'
  }
} catch {
  foreach ($launch in $launches) {
    Get-CimInstance Win32_Process -Filter "ProcessId = $($launch.Process.Id) OR ParentProcessId = $($launch.Process.Id)" |
      Select-Object Name, ProcessId, ParentProcessId, ExecutablePath | Format-Table -AutoSize | Out-Host
  }
  throw
} finally {
  if ($checkRecovery) {
    foreach ($launch in $launches) {
      $marker = Join-Path $instanceRoot "$($launch.Instance)/crash-recovery.run"
      Remove-Item -LiteralPath $marker -Force -ErrorAction SilentlyContinue
    }
    if ($newWrapper -and !$newWrapper.HasExited) { taskkill.exe /PID $newWrapper.Id /T /F | Out-Host }
  }
  foreach ($launch in $launches) {
    if (!$launch.Process.HasExited) {
      taskkill.exe /PID $launch.Process.Id /T /F | Out-Host
      $launch.Process.WaitForExit(10000) | Out-Null
    }
  }
  Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}
