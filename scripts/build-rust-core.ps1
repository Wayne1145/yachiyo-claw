param(
  [string[]]$Targets = @('aarch64-linux-android', 'x86_64-linux-android'),

  [ValidateSet('release', 'debug')]
  [string]$Profile = 'release',

  [switch]$SkipStage,
  [switch]$SkipVerify,
  [switch]$NoProxy
)

$ErrorActionPreference = 'Stop'

$workspaceRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$rustWorkspace = Join-Path $workspaceRoot 'rust\yachiyo-core'
$cacheRoot = Join-Path $workspaceRoot '.cache'
$toolsRoot = Join-Path $workspaceRoot '.tools'
$jniLibsRoot = Join-Path $workspaceRoot 'android\app\src\main\jniLibs'

if (-not (Test-Path -LiteralPath (Join-Path $rustWorkspace 'Cargo.toml') -PathType Leaf)) {
  throw "Rust workspace Cargo.toml not found at $rustWorkspace"
}

$toolchainLockPath = Join-Path $workspaceRoot 'toolchain.lock.json'
$ndkVersion = '28.1.13356709'
$minSdk = 30
if (Test-Path -LiteralPath $toolchainLockPath -PathType Leaf) {
  $toolchainLock = Get-Content -Raw -LiteralPath $toolchainLockPath | ConvertFrom-Json
  if ($toolchainLock.android.ndk) { $ndkVersion = [string]$toolchainLock.android.ndk }
  if ($toolchainLock.android.minSdk) { $minSdk = [int]$toolchainLock.android.minSdk }
}

$ndkRoot = Join-Path $toolsRoot ("android-sdk\ndk\$ndkVersion")
$ndkBin = Join-Path $ndkRoot 'toolchains\llvm\prebuilt\windows-x86_64\bin'
$clangExe = Join-Path $ndkBin 'clang.exe'
$clangxxExe = Join-Path $ndkBin 'clang++.exe'
$llvmArExe = Join-Path $ndkBin 'llvm-ar.exe'
$llvmRanlibExe = Join-Path $ndkBin 'llvm-ranlib.exe'
$llvmReadelfExe = Join-Path $ndkBin 'llvm-readelf.exe'
$llvmNmExe = Join-Path $ndkBin 'llvm-nm.exe'

foreach ($required in @($clangExe, $clangxxExe, $llvmArExe)) {
  if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
    throw "Required Android NDK tool is missing: $required"
  }
}

# Strictly pin ALL Cargo writes, target artifacts, and temp files to D: workspace cache.
# C:\Users\ronfu\.rustup is treated as strictly READ-ONLY.
$env:CARGO_HOME = Join-Path $cacheRoot 'cargo'
$env:CARGO_TARGET_DIR = Join-Path $cacheRoot 'cargo-target'
$env:RUSTUP_HOME = if ($env:RUSTUP_HOME) { $env:RUSTUP_HOME } else { 'C:\Users\ronfu\.rustup' }
$env:TEMP = Join-Path $cacheRoot 'tmp'
$env:TMP = $env:TEMP
$env:CARGO_BUILD_JOBS = if ($env:CARGO_BUILD_JOBS) { $env:CARGO_BUILD_JOBS } else { '2' }
$env:CARGO_INCREMENTAL = '0'

if ($NoProxy) {
  $env:HTTP_PROXY = $null
  $env:HTTPS_PROXY = $null
  $env:ALL_PROXY = $null
}

@(
  $env:CARGO_HOME,
  $env:CARGO_TARGET_DIR,
  $env:TEMP
) | ForEach-Object { New-Item -ItemType Directory -Force -Path $_ | Out-Null }

# Ensure cargo/rustc from read-only toolchain are discoverable without writing to C:
$cargoBinDir = 'C:\Users\ronfu\.cargo\bin'
if ((Test-Path -LiteralPath $cargoBinDir -PathType Container) -and ($env:Path -notlike "*$cargoBinDir*")) {
  $env:Path = "$cargoBinDir;$env:Path"
}

$cargoCmd = Get-Command cargo -ErrorAction SilentlyContinue
if (-not $cargoCmd) {
  throw 'cargo executable not found in PATH or C:\Users\ronfu\.cargo\bin'
}

# Configure NDK Clang API 30 cross-compilation for both Android ABIs (no OpenSSL).
$env:ANDROID_NDK_HOME = $ndkRoot
$env:ANDROID_NDK_ROOT = $ndkRoot

$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = $clangExe
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_AR = $llvmArExe
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS = "-C link-arg=--target=aarch64-linux-android$minSdk -C link-arg=-Wl,-z,max-page-size=16384"
$env:CC_aarch64_linux_android = $clangExe
$env:CXX_aarch64_linux_android = $clangxxExe
$env:AR_aarch64_linux_android = $llvmArExe
$env:CFLAGS_aarch64_linux_android = "--target=aarch64-linux-android$minSdk"
$env:CXXFLAGS_aarch64_linux_android = "--target=aarch64-linux-android$minSdk"

$env:CARGO_TARGET_X86_64_LINUX_ANDROID_LINKER = $clangExe
$env:CARGO_TARGET_X86_64_LINUX_ANDROID_AR = $llvmArExe
$env:CARGO_TARGET_X86_64_LINUX_ANDROID_RUSTFLAGS = "-C link-arg=--target=x86_64-linux-android$minSdk -C link-arg=-Wl,-z,max-page-size=16384"
$env:CC_x86_64_linux_android = $clangExe
$env:CXX_x86_64_linux_android = $clangxxExe
$env:AR_x86_64_linux_android = $llvmArExe
$env:CFLAGS_x86_64_linux_android = "--target=x86_64-linux-android$minSdk"
$env:CXXFLAGS_x86_64_linux_android = "--target=x86_64-linux-android$minSdk"

if (Test-Path -LiteralPath $llvmRanlibExe -PathType Leaf) {
  $env:RANLIB_aarch64_linux_android = $llvmRanlibExe
  $env:RANLIB_x86_64_linux_android = $llvmRanlibExe
}

$abiMap = @{
  'aarch64-linux-android' = 'arm64-v8a'
  'x86_64-linux-android'  = 'x86_64'
}

function Get-GzipByteLength {
  param([Parameter(Mandatory = $true)][string]$FilePath)
  $raw = [IO.File]::ReadAllBytes($FilePath)
  $ms = New-Object System.IO.MemoryStream
  try {
    $gz = New-Object System.IO.Compression.GZipStream($ms, [System.IO.Compression.CompressionLevel]::Optimal, $true)
    try {
      $gz.Write($raw, 0, $raw.Length)
    } finally {
      $gz.Dispose()
    }
    return $ms.Length
  } finally {
    $ms.Dispose()
  }
}

Write-Host "=== Building Yachiyo Rust Core (Profile=$Profile, NDK=$ndkVersion, API=$minSdk) ==="
Write-Host "CARGO_HOME=$($env:CARGO_HOME)"
Write-Host "CARGO_TARGET_DIR=$($env:CARGO_TARGET_DIR)"
Write-Host "RUSTUP_HOME=$($env:RUSTUP_HOME) (read-only)"

$manifestPath = Join-Path $rustWorkspace 'Cargo.toml'
$summary = @()

foreach ($target in $Targets) {
  if (-not $abiMap.ContainsKey($target)) {
    throw "Unsupported Android Rust target: $target (supported: $($abiMap.Keys -join ', '))"
  }
  $abi = $abiMap[$target]

  $cargoArgs = @('build', '-j', $env:CARGO_BUILD_JOBS, '--manifest-path', $manifestPath, '-p', 'yachiyo-ffi', '--target', $target)
  if ($Profile -eq 'release') {
    $cargoArgs += '--release'
  }

  Write-Host "`n--- Compiling yachiyo-ffi for $target ($abi) ---"
  Push-Location -LiteralPath $rustWorkspace
  try {
    & $cargoCmd.Source @cargoArgs
    $buildExitCode = $LASTEXITCODE
  } finally {
    Pop-Location
  }
  if ($buildExitCode -ne 0) {
    throw "Cargo cross-compile failed for target $target (exit code $buildExitCode)"
  }

  $builtSo = Join-Path $env:CARGO_TARGET_DIR "$target\$Profile\libyachiyo_core.so"
  if (-not (Test-Path -LiteralPath $builtSo -PathType Leaf)) {
    throw "Expected compiled shared library not found: $builtSo"
  }

  if (-not $SkipVerify) {
    if (Test-Path -LiteralPath $llvmReadelfExe -PathType Leaf) {
      $dynamicInfo = & $llvmReadelfExe -d $builtSo 2>&1
      if ($LASTEXITCODE -ne 0) {
        throw "llvm-readelf failed on $builtSo"
      }
      $neededLines = $dynamicInfo | Where-Object { $_ -match '\(NEEDED\)' }
      Write-Host "NEEDED shared libraries ($abi):"
      $neededLines | ForEach-Object { Write-Host "  $_" }
      $forbidden = $neededLines | Where-Object { $_ -match 'libssl|libcrypto' }
      if ($forbidden) {
        throw "Forbidden OpenSSL dynamic dependency detected in ${builtSo}: $($forbidden -join '; ')"
      }
    }

    if (Test-Path -LiteralPath $llvmNmExe -PathType Leaf) {
      $jniSymbols = & $llvmNmExe -D --defined-only $builtSo 2>&1 |
        Where-Object { $_ -match 'Java_io_github_yachiyoclaw_rustcore_RustCoreNative_' }
      if ($LASTEXITCODE -ne 0) {
        throw "llvm-nm failed on $builtSo"
      }
      $symbolCount = @($jniSymbols).Count
      Write-Host "Exported RustCoreNative JNI symbols ($abi): $symbolCount"
      if ($symbolCount -lt 20) {
        throw "Expected at least 20 exported RustCoreNative JNI symbols in $builtSo, found $symbolCount"
      }
    }
  }

  $destPath = $builtSo
  if (-not $SkipStage) {
    $abiDir = Join-Path $jniLibsRoot $abi
    New-Item -ItemType Directory -Force -Path $abiDir | Out-Null
    $destPath = Join-Path $abiDir 'libyachiyo_core.so'
    Copy-Item -LiteralPath $builtSo -Destination $destPath -Force
  }

  $rawBytes = (Get-Item -LiteralPath $destPath).Length
  $gzBytes = Get-GzipByteLength -FilePath $destPath
  $summary += [pscustomobject]@{
    Target       = $target
    Abi          = $abi
    Output       = $destPath
    RawMB        = [Math]::Round($rawBytes / 1MB, 2)
    GzipMB       = [Math]::Round($gzBytes / 1MB, 2)
    RawBytes     = $rawBytes
    GzipBytes    = $gzBytes
  }
}

Write-Host "`n=== Yachiyo Rust Core Build Summary ==="
$summary | Format-Table -AutoSize
