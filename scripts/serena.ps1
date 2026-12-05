param([Parameter(ValueFromRemainingArguments = $true)][string[]]$SerenaArgs)

$ErrorActionPreference = 'Stop'
$workspace = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$env:SERENA_HOME = Join-Path $workspace '.cache/serena'
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'
$env:UV_CACHE_DIR = Join-Path $workspace '.cache/uv'
$env:UV_TOOL_DIR = Join-Path $workspace '.tools/uv-tools'
$env:UV_TOOL_BIN_DIR = Join-Path $workspace '.tools/serena/bin'
$env:UV_PYTHON_INSTALL_DIR = Join-Path $workspace '.tools/uv-python'
$env:npm_config_cache = Join-Path $workspace '.cache/npm'
$env:GRADLE_USER_HOME = Join-Path $workspace '.cache/gradle'
$env:ANDROID_USER_HOME = Join-Path $workspace '.cache/android-user'
$env:ANDROID_HOME = Join-Path $workspace '.tools/android-sdk'
$env:JAVA_HOME = Join-Path $workspace '.tools/jdk-21'
$env:TEMP = Join-Path $workspace '.cache/serena/tmp'
$env:TMP = $env:TEMP
$env:HTTP_PROXY = if ($env:YACHIYO_PROXY_URL) { $env:YACHIYO_PROXY_URL } else { 'http://127.0.0.1:7890' }
$env:HTTPS_PROXY = $env:HTTP_PROXY
$env:NO_PROXY = 'localhost,127.0.0.1,::1'
$env:PATH = "$workspace\.tools\node-v22.23.1-win-x64;$env:JAVA_HOME\bin;$env:PATH"
foreach ($directory in @($env:SERENA_HOME, $env:TEMP, $env:GRADLE_USER_HOME, $env:npm_config_cache)) {
  New-Item -ItemType Directory -Path $directory -Force | Out-Null
}
foreach ($name in @('serena_config.yml', 'maven-settings.xml')) {
  $target = Join-Path $env:SERENA_HOME $name
  if (-not (Test-Path -LiteralPath $target)) {
    Copy-Item -LiteralPath (Join-Path $workspace ".serena/config/$name") -Destination $target
  }
}
$python = Join-Path $workspace '.tools/uv-tools/serena-agent/Scripts/python.exe'
$entrypoint = Join-Path $workspace 'scripts/serena-local.py'
if (-not (Test-Path -LiteralPath $python)) { throw 'Install pinned serena-agent==1.7.0 first; see docs/development/serena.md.' }
if (-not $SerenaArgs -or $SerenaArgs[0] -eq 'mcp') {
  & $python $entrypoint start-mcp-server --project $workspace --context codex --language-backend LSP --transport stdio --enable-web-dashboard False --enable-gui-log-window False --open-web-dashboard False
} else {
  & $python $entrypoint @SerenaArgs
}
exit $LASTEXITCODE
