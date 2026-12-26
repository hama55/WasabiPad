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

$versionPattern = '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$'
if ($current -notmatch '^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$') {
    throw "Cargo.toml のバージョン形式が不正です: $current"
}
$majorNum = [int]$Matches[1]
$minorNum = [int]$Matches[2]
$patchNum = [int]$Matches[3]
$patch = "$majorNum.$minorNum.$($patchNum + 1)"
$minor = "$majorNum.$($minorNum + 1).0"
$major = "$($majorNum + 1).0.0"
Write-Host "候補: patch=$patch / minor=$minor / major=$major"

$next = (Read-Host '次のバージョンを入力 (major.minor.patch[-prerelease]、空で中止。p/m/M で候補選択)').Trim()
switch -CaseSensitive ($next) {
    'p' { $next = $patch }
    'm' { $next = $minor }
    'M' { $next = $major }
}
if (-not $next) { Write-Host '中止しました。'; return }
if ($next -notmatch $versionPattern) { throw "形式が不正です: $next" }

$confirm = Read-Host "v$next をリリースします (コミット・タグ作成・push まで実行)。よろしいですか? (y/N)"
if ($confirm -ne 'y') { Write-Host '中止しました。'; return }

npm run release -- $next
if ($LASTEXITCODE -ne 0) {
    $remoteTag = (git ls-remote --tags origin "refs/tags/v$next" 2>$null)
    if ($remoteTag) {
        throw "リリースに失敗しました (exit $LASTEXITCODE)。v$next はすでにリモートへ push 済みのため、同じタグは作り直さず、原因修正後に次のパッチ版でリリースしてください。"
    }
    throw "リリースに失敗しました (exit $LASTEXITCODE)。タグ v$next は未 push のため、原因を修正して同じバージョンで再実行できます。"
}
Write-Host "v$next のリリースを push しました。GitHub Actions を確認してください。"
}

$failed = $false
try {
    Invoke-Release
} catch {
    $failed = $true
    Write-Host "エラー: $($_.Exception.Message)" -ForegroundColor Red
} finally {
    Read-Host 'Enter キーで閉じます'
}
if ($failed) {
    exit 1
}
