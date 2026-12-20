$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$renderScript = Join-Path $scriptDir "render-preview.ps1"
$sampleTex = Join-Path $scriptDir "sample.tex"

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

# 1. 引数不足時は終了コード 2 で終了すること
$missingArg = Invoke-Render @()
if ($missingArg.ExitCode -ne 2) {
  throw "Expected exit code 2 for missing args, got $($missingArg.ExitCode)"
}

$tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("wasabipad-tex-check-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tempDir -Force | Out-Null

try {
  $outHtml = Join-Path $tempDir "index.html"
  $hasLuaLatex = $null -ne (Get-Command lualatex -ErrorAction SilentlyContinue)
  $hasDvisvgm = $null -ne (Get-Command dvisvgm -ErrorAction SilentlyContinue)

  if ($hasLuaLatex -and $hasDvisvgm) {
    $res = Invoke-Render @($sampleTex, $outHtml)
    if ($res.ExitCode -ne 0) {
      throw "render-preview.ps1 failed (exit $($res.ExitCode)): $($res.StdErr)"
    }
    if (-not (Test-Path -LiteralPath $outHtml -PathType Leaf)) {
      throw "index.html was not generated."
    }
    $svgFiles = @(Get-ChildItem -LiteralPath $tempDir -Filter "page-*.svg" -File)
    if ($svgFiles.Count -lt 1) {
      throw "No page-*.svg files were generated."
    }
    $html = [System.IO.File]::ReadAllText($outHtml, [System.Text.UTF8Encoding]::new($false))
    if ($html -notmatch "sample\.tex" -or $html -notmatch 'src="page-001\.svg"') {
      throw "Generated HTML does not contain expected sample.tex title or page-001.svg image."
    }
    Write-Host "OK: tex-file-type preview generated ($($svgFiles.Count) page SVG(s) + index.html)."
  } else {
    $res = Invoke-Render @($sampleTex, $outHtml)
    if ($res.ExitCode -ne 1) {
      throw "Expected exit code 1 when TeX tools are missing, got $($res.ExitCode)"
    }
    if ($res.StdErr -notmatch "lualatex|dvisvgm") {
      throw "Expected missing tool guidance in stderr, got: $($res.StdErr)"
    }
    Write-Host "OK: missing-tool error handling verified (skipped full TeX render because lualatex/dvisvgm is not installed)."
  }
} finally {
  if (Test-Path -LiteralPath $tempDir) {
    Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
