$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$renderScript = Join-Path $scriptDir "render-preview.ps1"
$targetDll = Join-Path $env:SystemRoot "System32\version.dll"

function Invoke-Render([string[]]$Arguments) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = "powershell.exe"
  $escaped = ($Arguments | ForEach-Object { '"' + $_.Replace('"', '\"') + '"' }) -join " "
  $psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$renderScript`" $escaped"
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [System.Text.UTF8Encoding]::new($false)
  $psi.StandardErrorEncoding = [System.Text.UTF8Encoding]::new($false)
  $proc = [System.Diagnostics.Process]::Start($psi)
  $stdout = $proc.StandardOutput.ReadToEnd()
  $stderr = $proc.StandardError.ReadToEnd()
  $proc.WaitForExit()
  return [pscustomobject]@{
    ExitCode = $proc.ExitCode
    StdOut   = $stdout
    StdErr   = $stderr
  }
}

# 1. 引数不足時は終了コード 2
$missingArg = Invoke-Render @()
if ($missingArg.ExitCode -ne 2) {
  throw "Expected exit code 2 for missing args, got $($missingArg.ExitCode)"
}

# 2. Windows 標準の version.dll をメモリ出力で解析できること
if (-not (Test-Path -LiteralPath $targetDll -PathType Leaf)) {
  throw "Target Windows DLL not found: $targetDll"
}

$res = Invoke-Render @($targetDll)
if ($res.ExitCode -ne 0) {
  throw "render-preview.ps1 failed on version.dll (exit $($res.ExitCode)): $($res.StdErr)"
}
if ($res.StdOut -notmatch "<!doctype html>" -or $res.StdOut -notmatch "version\.dll") {
  throw "Output HTML missing expected doctype or version.dll heading."
}
if ($res.StdOut -notmatch "GetFileVersionInfoW") {
  throw "Output HTML missing expected exported function GetFileVersionInfoW."
}
if ($res.StdOut -notmatch "インポート DLL 一覧") {
  throw "Output HTML missing import DLL section."
}

# 3. 非 PE ファイル指定時は終了コード 1 とエラー出力を返すこと
$tempFile = Join-Path ([System.IO.Path]::GetTempPath()) ("wasabipad-dll-check-" + [System.Guid]::NewGuid().ToString("N") + ".dll")
[System.IO.File]::WriteAllText($tempFile, "not a pe binary", [System.Text.UTF8Encoding]::new($false))
try {
  $bad = Invoke-Render @($tempFile)
  if ($bad.ExitCode -ne 1) {
    throw "Expected exit code 1 for non-PE file, got $($bad.ExitCode)"
  }
  if ([string]::IsNullOrWhiteSpace($bad.StdErr)) {
    throw "Expected non-empty stderr for non-PE file."
  }
} finally {
  Remove-Item -LiteralPath $tempFile -Force -ErrorAction SilentlyContinue
}

Write-Host "OK: dll-memory-type preview verified against $targetDll (HTML length: $($res.StdOut.Length) chars)."
