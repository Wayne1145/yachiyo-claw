param(
  [ValidateSet('release', 'debug')]
  [string]$Variant = 'release',

  [switch]$DebugSlim,

  [ValidateSet('arm64-v8a', 'x86_64', 'arm64-v8a,x86_64')]
  [string]$Abi = 'arm64-v8a',

  [switch]$BundleAsr,
  [switch]$SkipRust,
  [switch]$SkipWebSync,
  [switch]$UseProxy,
  [switch]$DryRun,

  [ValidateRange(1, 16)]
  [int]$GradleMaxWorkers = 4,

  [ValidateRange(1, 16)]
  [int]$CargoJobs = 4
)

$ErrorActionPreference = 'Stop'

$workspaceRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$cacheRoot = Join-Path $workspaceRoot '.cache'
$rustScript = Join-Path $workspaceRoot 'scripts\build-rust-core.ps1'
$envScript = Join-Path $workspaceRoot 'scripts\yachiyo-env.ps1'
$jniLibsRoot = Join-Path $workspaceRoot 'android\app\src\main\jniLibs'
$assetsAsrDir = Join-Path $workspaceRoot 'android\app\src\main\assets\asr'
$keystorePath = Join-Path $workspaceRoot '.keys\newdreamstudio.keystore'

$effectiveVariant = if ($DebugSlim) { 'debug' } else { $Variant }
$gradleTask = if ($effectiveVariant -eq 'release') { ':app:assembleRelease' } else { ':app:assembleDebug' }
$bundleAsrProp = if ($BundleAsr) { 'true' } else { 'false' }
$targetApkPath = if ($effectiveVariant -eq 'release') {
  Join-Path $workspaceRoot 'android\app\build\outputs\apk\release\app-release.apk'
} else {
  Join-Path $workspaceRoot 'android\app\build\outputs\apk\debug\app-debug.apk'
}
$debugBaselineApkPath = Join-Path $workspaceRoot 'android\app\build\outputs\apk\debug\app-debug.apk'

$abiList = @($Abi.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$abiToRustTarget = @{
  'arm64-v8a' = 'aarch64-linux-android'
  'x86_64'    = 'x86_64-linux-android'
}
$rustTargets = @($abiList | ForEach-Object { $abiToRustTarget[$_] })

# Keep every cache and temp path strictly on the workspace D: drive.
$env:CARGO_HOME = Join-Path $cacheRoot 'cargo'
$env:CARGO_TARGET_DIR = Join-Path $cacheRoot 'cargo-target'
$env:CARGO_BUILD_JOBS = [string]$CargoJobs
$env:CARGO_INCREMENTAL = '0'
$env:TEMP = Join-Path $cacheRoot 'tmp'
$env:TMP = $env:TEMP

if (-not $DryRun) {
  @($env:CARGO_HOME, $env:CARGO_TARGET_DIR, $env:TEMP) | ForEach-Object {
    New-Item -ItemType Directory -Force -Path $_ | Out-Null
  }
}

Add-Type -AssemblyName System.IO.Compression.FileSystem

function Format-MB {
  param([long]$Bytes)
  return ('{0:N2} MB' -f ($Bytes / 1MB))
}

function Format-DeltaMB {
  param([long]$BeforeBytes, [long]$AfterBytes)
  $delta = $AfterBytes - $BeforeBytes
  $sign = if ($delta -gt 0) { '+' } elseif ($delta -lt 0) { '-' } else { '' }
  return ('{0}{1:N2} MB ({2}{3:N0} B)' -f $sign, ([Math]::Abs($delta) / 1MB), $sign, [Math]::Abs($delta))
}

function Get-ApkSizeBreakdown {
  param([string]$ApkPath)

  if (-not (Test-Path -LiteralPath $ApkPath -PathType Leaf)) {
    return $null
  }

  $fileInfo = Get-Item -LiteralPath $ApkPath
  $buckets = [ordered]@{
    'assets/asr/**'       = @{ Compressed = [long]0; Uncompressed = [long]0; Entries = 0 }
    'assets/public/**'    = @{ Compressed = [long]0; Uncompressed = [long]0; Entries = 0 }
    'assets/** (other)'   = @{ Compressed = [long]0; Uncompressed = [long]0; Entries = 0 }
    'lib/*/libyachiyo_core.so' = @{ Compressed = [long]0; Uncompressed = [long]0; Entries = 0 }
    'lib/** (other .so)'  = @{ Compressed = [long]0; Uncompressed = [long]0; Entries = 0 }
    'classes*.dex'        = @{ Compressed = [long]0; Uncompressed = [long]0; Entries = 0 }
    'res & resources.arsc'= @{ Compressed = [long]0; Uncompressed = [long]0; Entries = 0 }
    'other'               = @{ Compressed = [long]0; Uncompressed = [long]0; Entries = 0 }
  }
  $rustCoreEntries = @()

  $zip = [System.IO.Compression.ZipFile]::OpenRead($ApkPath)
  try {
    foreach ($entry in $zip.Entries) {
      $name = $entry.FullName
      $comp = [long]$entry.CompressedLength
      $raw = [long]$entry.Length
      if ($name -like 'assets/asr/*') {
        $key = 'assets/asr/**'
      } elseif ($name -like 'assets/public/*') {
        $key = 'assets/public/**'
      } elseif ($name -like 'assets/*') {
        $key = 'assets/** (other)'
      } elseif ($name -match '^lib/([^/]+)/libyachiyo_core\.so$') {
        $key = 'lib/*/libyachiyo_core.so'
        $rustCoreEntries += [pscustomobject]@{
          Entry            = $name
          Abi              = $Matches[1]
          RawBytes         = $raw
          CompressedBytes  = $comp
          RawMB            = [Math]::Round($raw / 1MB, 2)
          CompressedMB     = [Math]::Round($comp / 1MB, 2)
        }
      } elseif ($name -like 'lib/*') {
        $key = 'lib/** (other .so)'
      } elseif ($name -match '^classes\d*\.dex$') {
        $key = 'classes*.dex'
      } elseif ($name -like 'res/*' -or $name -eq 'resources.arsc') {
        $key = 'res & resources.arsc'
      } else {
        $key = 'other'
      }
      $buckets[$key].Compressed += $comp
      $buckets[$key].Uncompressed += $raw
      $buckets[$key].Entries += 1
    }
  } finally {
    $zip.Dispose()
  }

  return [pscustomobject]@{
    Path            = $ApkPath
    TotalBytes      = [long]$fileInfo.Length
    TotalMB         = [Math]::Round($fileInfo.Length / 1MB, 2)
    Buckets         = $buckets
    RustCoreEntries = $rustCoreEntries
    AsrEntryCount   = $buckets['assets/asr/**'].Entries
    AsrCompressed   = $buckets['assets/asr/**'].Compressed
  }
}

function Get-StagedRustCoreSnapshot {
  $rows = @()
  foreach ($abiItem in @('arm64-v8a', 'x86_64')) {
    $soPath = Join-Path $jniLibsRoot "$abiItem\libyachiyo_core.so"
    if (Test-Path -LiteralPath $soPath -PathType Leaf) {
      $bytes = (Get-Item -LiteralPath $soPath).Length
      $rows += [pscustomobject]@{
        Abi      = $abiItem
        Path     = $soPath
        Exists   = $true
        RawBytes = [long]$bytes
        RawMB    = [Math]::Round($bytes / 1MB, 2)
      }
    } else {
      $rows += [pscustomobject]@{
        Abi      = $abiItem
        Path     = $soPath
        Exists   = $false
        RawBytes = [long]0
        RawMB    = 0.0
      }
    }
  }
  return $rows
}

function Write-BreakdownTable {
  param(
    [Parameter(Mandatory = $true)][string]$Title,
    [Parameter(Mandatory = $true)]$Breakdown
  )
  Write-Host "`n--- $Title ---"
  Write-Host ("APK: {0} ({1} / {2:N0} bytes)" -f $Breakdown.Path, (Format-MB $Breakdown.TotalBytes), $Breakdown.TotalBytes)
  $table = foreach ($kvp in $Breakdown.Buckets.GetEnumerator()) {
    [pscustomobject]@{
      Category        = $kvp.Key
      Entries         = $kvp.Value.Entries
      ApkCompressedMB = [Math]::Round($kvp.Value.Compressed / 1MB, 2)
      RawMB           = [Math]::Round($kvp.Value.Uncompressed / 1MB, 2)
      ApkBytes        = $kvp.Value.Compressed
    }
  }
  $table | Format-Table -AutoSize
  if ($Breakdown.RustCoreEntries.Count -gt 0) {
    Write-Host 'Packaged libyachiyo_core.so inside APK:'
    $Breakdown.RustCoreEntries | Select-Object Entry, RawMB, CompressedMB, RawBytes, CompressedBytes | Format-Table -AutoSize
  } else {
    Write-Host 'Packaged libyachiyo_core.so inside APK: (none)'
  }
}

function Invoke-CheckedScript {
  param(
    [Parameter(Mandatory = $true)][string]$Label,
    [Parameter(Mandatory = $true)][string]$ScriptPath,
    [Parameter(Mandatory = $true)][string[]]$Arguments
  )
  $rendered = "powershell -ExecutionPolicy Bypass -File `"$ScriptPath`" " + ($Arguments -join ' ')
  Write-Host "`n>>> [$Label]"
  Write-Host "    $rendered"
  if ($DryRun) {
    return
  }
  & $ScriptPath @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "$Label failed with exit code $LASTEXITCODE"
  }
}

Write-Host '=== Yachiyo Claw Phase-0 + Rust Core Slim Build ==='
Write-Host ("Workspace        : {0}" -f $workspaceRoot)
Write-Host ("Variant          : {0} ({1})" -f $effectiveVariant, $gradleTask)
Write-Host ("ABI Filter       : {0} (Rust targets: {1})" -f $Abi, ($rustTargets -join ', '))
Write-Host ("Bundle ASR Assets: {0} (-PyachiyoBundleAsr={0})" -f $bundleAsrProp)
Write-Host ("D: Cache Root    : {0}" -f $cacheRoot)
Write-Host ("DryRun           : {0}" -f [bool]$DryRun)

if (Test-Path -LiteralPath $assetsAsrDir -PathType Container) {
  $asrFiles = Get-ChildItem -LiteralPath $assetsAsrDir -Recurse -File
  $asrRawBytes = ($asrFiles | Measure-Object -Property Length -Sum).Sum
  Write-Host ("Source assets/asr: {0} files, {1} raw ({2:N0} bytes)" -f $asrFiles.Count, (Format-MB $asrRawBytes), $asrRawBytes)
}

if ($effectiveVariant -eq 'release') {
  $hasKeystore = Test-Path -LiteralPath $keystorePath -PathType Leaf
  $hasStorePwd = -not [string]::IsNullOrEmpty($env:YACHIYO_KEYSTORE_PASSWORD)
  $hasKeyPwd = -not [string]::IsNullOrEmpty($env:YACHIYO_KEY_PASSWORD)
  if (-not ($hasKeystore -and $hasStorePwd -and $hasKeyPwd)) {
    $msg = "Release signing requires $keystorePath, YACHIYO_KEYSTORE_PASSWORD, and YACHIYO_KEY_PASSWORD. Use -DebugSlim to build a slim debug APK without release credentials."
    if ($DryRun) {
      Write-Host ("WARNING (DryRun) : {0}" -f $msg)
    } else {
      throw $msg
    }
  }
}

$beforeTargetApk = Get-ApkSizeBreakdown -ApkPath $targetApkPath
$beforeBaselineApk = if ($beforeTargetApk) { $beforeTargetApk } else { Get-ApkSizeBreakdown -ApkPath $debugBaselineApkPath }
$beforeSo = Get-StagedRustCoreSnapshot

Write-Host "`n--- BEFORE Staged jniLibs/*/libyachiyo_core.so ---"
$beforeSo | Select-Object Abi, Exists, RawMB, RawBytes | Format-Table -AutoSize
if ($beforeBaselineApk) {
  $baselineLabel = if ($beforeTargetApk) { 'BEFORE Target APK' } else { 'BEFORE Baseline Debug APK' }
  Write-BreakdownTable -Title $baselineLabel -Breakdown $beforeBaselineApk
} else {
  Write-Host 'BEFORE APK: none found yet.'
}

$proxyArgs = [System.Collections.Generic.List[string]]::new()
if (-not $UseProxy) {
  $proxyArgs.Add('-NoProxy')
}

if (-not $SkipRust) {
  $rustArgsDisplay = @('-Targets', ($rustTargets -join ','), '-Profile', 'release') + @($proxyArgs)
  Write-Host "`n>>> [Step 1/3: Cross-compile Rust Core (yachiyo-ffi)]"
  Write-Host ("    powershell -ExecutionPolicy Bypass -File `"{0}`" {1}" -f $rustScript, ($rustArgsDisplay -join ' '))
  if (-not $DryRun) {
    $rustParams = @{
      Targets = [string[]]$rustTargets
      Profile = 'release'
    }
    if (-not $UseProxy) {
      $rustParams.NoProxy = $true
    }
    & $rustScript @rustParams
    if ($LASTEXITCODE -ne 0) {
      throw "Step 1/3: Cross-compile Rust Core (yachiyo-ffi) failed with exit code $LASTEXITCODE"
    }
  }
} else {
  Write-Host "`n>>> [Step 1/3] Skipped Rust cross-compile (-SkipRust)"
}

if (-not $SkipWebSync) {
  $webArgs = @($proxyArgs) + @('pnpm', 'run', 'mobile:sync:android')
  Invoke-CheckedScript -Label 'Step 2/3: Sync Android Web Assets (mobile:sync:android)' -ScriptPath $envScript -Arguments $webArgs
} else {
  Write-Host "`n>>> [Step 2/3] Skipped web sync (-SkipWebSync)"
}

$gradleArgs = @($proxyArgs) + @(
  'gradle',
  $gradleTask,
  '-PskipWebSync',
  "-PyachiyoAbi=$Abi",
  "-PyachiyoBundleAsr=$bundleAsrProp",
  '--no-daemon',
  "--max-workers=$GradleMaxWorkers"
)
Invoke-CheckedScript -Label "Step 3/3: Assemble Slim Android APK ($gradleTask)" -ScriptPath $envScript -Arguments $gradleArgs

if ($DryRun) {
  Write-Host "`n=== DryRun Complete (zero build tools executed, zero files modified) ==="
  exit 0
}

$afterApk = Get-ApkSizeBreakdown -ApkPath $targetApkPath
if (-not $afterApk) {
  throw "Expected APK output not found after Gradle build: $targetApkPath"
}
$afterSo = Get-StagedRustCoreSnapshot

Write-Host "`n--- AFTER Staged jniLibs/*/libyachiyo_core.so ---"
$afterSo | Select-Object Abi, Exists, RawMB, RawBytes | Format-Table -AutoSize
Write-BreakdownTable -Title 'AFTER Built APK' -Breakdown $afterApk

if (-not $BundleAsr -and $afterApk.AsrEntryCount -ne 0) {
  throw "Expected 0 assets/asr/** entries when -PyachiyoBundleAsr=false, found $($afterApk.AsrEntryCount)!"
}

Write-Host "`n=== BEFORE vs AFTER Size Summary ==="
if ($beforeBaselineApk) {
  $beforeAsrBytes = $beforeBaselineApk.AsrCompressed
  $afterAsrBytes = $afterApk.AsrCompressed
  $beforeSoBytes = $beforeBaselineApk.Buckets['lib/*/libyachiyo_core.so'].Compressed
  $afterSoBytes = $afterApk.Buckets['lib/*/libyachiyo_core.so'].Compressed
  @(
    [pscustomobject]@{
      Metric   = 'Total APK'
      BeforeMB = $beforeBaselineApk.TotalMB
      AfterMB  = $afterApk.TotalMB
      Delta    = Format-DeltaMB -BeforeBytes $beforeBaselineApk.TotalBytes -AfterBytes $afterApk.TotalBytes
    },
    [pscustomobject]@{
      Metric   = 'assets/asr/** (APK compressed)'
      BeforeMB = [Math]::Round($beforeAsrBytes / 1MB, 2)
      AfterMB  = [Math]::Round($afterAsrBytes / 1MB, 2)
      Delta    = Format-DeltaMB -BeforeBytes $beforeAsrBytes -AfterBytes $afterAsrBytes
    },
    [pscustomobject]@{
      Metric   = 'lib/*/libyachiyo_core.so (APK compressed)'
      BeforeMB = [Math]::Round($beforeSoBytes / 1MB, 2)
      AfterMB  = [Math]::Round($afterSoBytes / 1MB, 2)
      Delta    = Format-DeltaMB -BeforeBytes $beforeSoBytes -AfterBytes $afterSoBytes
    }
  ) | Format-Table -AutoSize
} else {
  Write-Host ("Built APK: {0} ({1:N0} bytes)" -f (Format-MB $afterApk.TotalBytes), $afterApk.TotalBytes)
}
