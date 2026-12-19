#Requires -Version 5.1
# リリース実行スクリプト。現在の版を表示し、次の版を対話入力して `npm run release` を実行する。
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent $PSScriptRoot)

function Invoke-Release {
# 現在版: Cargo.toml [workspace.package].version（release.mjsが基準にする値）
$cargo = Get-Content Cargo.toml -Raw
if ($cargo -notmatch '(?ms)\[workspace\.package\].*?^version\s*=\s*"([^"]+)"') {
    throw 'Cargo.toml から現在のバージョンを取得できませんでした。'
}
$current = $Matches[1]
$latestTag = (git tag --list 'v*' --sort=-v:refname | Select-Object -First 1)
$branch = (git branch --show-current)

Write-Host "現在のバージョン : $current"
Write-Host "最新のタグ       : $latestTag"
Write-Host "ブランチ         : $branch"

$parts = $current.Split('.') | ForEach-Object { [int]$_ }
$patch = "$($parts[0]).$($parts[1]).$($parts[2] + 1)"
$minor = "$($parts[0]).$($parts[1] + 1).0"
$major = "$($parts[0] + 1).0.0"
Write-Host "候補: patch=$patch / minor=$minor / major=$major"

$next = (Read-Host '次のバージョンを入力 (major.minor.patch、空で中止。p/m/M で候補選択)').Trim()
switch -CaseSensitive ($next) {
    'p' { $next = $patch }
    'm' { $next = $minor }
    'M' { $next = $major }
}
if (-not $next) { Write-Host '中止しました。'; return }
if ($next -notmatch '^\d+\.\d+\.\d+$') { throw "形式が不正です: $next" }

$confirm = Read-Host "v$next をリリースします (コミット・タグ作成・push まで実行)。よろしいですか? (y/N)"
if ($confirm -ne 'y') { Write-Host '中止しました。'; return }

npm run release -- $next
if ($LASTEXITCODE -ne 0) { throw "リリースに失敗しました (exit $LASTEXITCODE)。同じタグは作り直さず、原因修正後に次のパッチ版でリリースしてください。" }
Write-Host "v$next のリリースを push しました。GitHub Actions を確認してください。"
}

try {
    Invoke-Release
} catch {
    Write-Host "エラー: $($_.Exception.Message)" -ForegroundColor Red
} finally {
    Read-Host 'Enter キーで閉じます'
}
