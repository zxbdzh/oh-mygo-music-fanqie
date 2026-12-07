# 从 GitHub Release 下载专有解密器并校验 sha256。
# ADR-0001：源码不进公开仓库，仓库只保留本脚本与校验和清单。
param(
  [string]$Version = "0.1.1",
  [string]$Repo = "zxbdzh/oh-mygo-music-fanqie"
)

$ErrorActionPreference = "Stop"

# 产物命名与构建脚本保持一致：win-x64 / mac-arm64 / linux-x64
$os = if ($env:OS -eq "Windows_NT") { "win" } elseif ($IsMacOS) { "mac" } else { "linux" }
$arch = if ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq "Arm64") { "arm64" } else { "x64" }
$ext = if ($os -eq "win") { ".exe" } else { "" }
$name = "fanqie-audio-$os-$arch$ext"

$root = Split-Path $PSScriptRoot -Parent
$dest = Join-Path (Join-Path $root "bin") "fanqie-audio$ext"
$url = "https://github.com/$Repo/releases/download/v$Version/$name"
$sums = Join-Path $PSScriptRoot "decryptor-sha256.txt"

New-Item -ItemType Directory -Force (Split-Path $dest) | Out-Null
Write-Host "下载 $url"
# Windows PowerShell 5.1 不读 HTTPS_PROXY 环境变量，需显式传 -Proxy
$iwr = @{ Uri = $url; OutFile = $dest; UseBasicParsing = $true }
if ($env:HTTPS_PROXY) { $iwr.Proxy = $env:HTTPS_PROXY }
Invoke-WebRequest @iwr

# 清单格式：<sha256>  <文件名>，与 sha256sum 兼容；# 开头为注释
$expected = Get-Content $sums |
  Where-Object { $_ -and -not $_.StartsWith("#") } |
  ForEach-Object {
    $parts = $_ -split '\s+', 2
    if ($parts.Count -eq 2 -and $parts[1].Trim() -eq $name) { $parts[0] }
  } |
  Select-Object -First 1

if (-not $expected) {
  Remove-Item $dest
  throw "清单 $sums 缺少 $name 的校验值"
}

$actual = (Get-FileHash $dest -Algorithm SHA256).Hash.ToLower()
if ($actual -ne $expected.ToLower()) {
  Remove-Item $dest
  throw "sha256 校验失败：期望 $expected，实际 $actual"
}

Write-Host "已安装 $dest"
