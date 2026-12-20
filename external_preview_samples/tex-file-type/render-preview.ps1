param(
  [Parameter(Position = 0)]
  [string]$InputPath,
  [Parameter(Position = 1)]
  [string]$OutputPath
)

$ErrorActionPreference = "Stop"

function Write-ErrorAndExit([string]$Message, [int]$ExitCode = 1) {
  [Console]::Error.WriteLine($Message)
  exit $ExitCode
}

if ([string]::IsNullOrWhiteSpace($InputPath) -or [string]::IsNullOrWhiteSpace($OutputPath)) {
  Write-ErrorAndExit "Usage: render-preview.ps1 <input-tex-path> <output-html-path>" 2
}

if (-not (Test-Path -LiteralPath $InputPath -PathType Leaf)) {
  Write-ErrorAndExit "Input file not found: $InputPath" 1
}

$lualatexCmd = Get-Command lualatex -ErrorAction SilentlyContinue
$dvisvgmCmd = Get-Command dvisvgm -ErrorAction SilentlyContinue
if (-not $lualatexCmd -or -not $dvisvgmCmd) {
  $missing = @()
  if (-not $lualatexCmd) { $missing += "lualatex" }
  if (-not $dvisvgmCmd) { $missing += "dvisvgm" }
  Write-ErrorAndExit (
    "必要な外部ツールが見つかりません: $($missing -join ', ')`n" +
    "TeX Live または MiKTeX をインストールし、lualatex と dvisvgm に PATH を通してください。`n" +
    "詳細は external_preview_samples\tex-file-type\README.md を参照してください。"
  ) 1
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$templatePath = Join-Path $scriptDir "template.html"
if (-not (Test-Path -LiteralPath $templatePath -PathType Leaf)) {
  Write-ErrorAndExit "Template not found: $templatePath" 1
}

$resolvedInput = (Resolve-Path -LiteralPath $InputPath).Path
$outputDir = Split-Path -Parent $OutputPath
if ([string]::IsNullOrWhiteSpace($outputDir)) {
  $outputDir = (Get-Location).Path
}
if (-not (Test-Path -LiteralPath $outputDir)) {
  New-Item -ItemType Directory -Path $outputDir -Force | Out-Null
}

$workDir = Join-Path ([System.IO.Path]::GetTempPath()) ("wasabipad-tex-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $workDir -Force | Out-Null

try {
  $inputDir = Split-Path -Parent $resolvedInput
  $fileName = Split-Path -Leaf $resolvedInput
  $baseName = [System.IO.Path]::GetFileNameWithoutExtension($resolvedInput)

  # Compile .tex -> .pdf in temp work directory (keep {output} folder clean)
  $prevLocation = Get-Location
  try {
    Set-Location -LiteralPath $inputDir
    $texOutput = & $lualatexCmd.Source `
      -interaction=nonstopmode `
      -halt-on-error `
      -file-line-error `
      "-output-directory=$workDir" `
      $resolvedInput 2>&1
    $texExit = $LASTEXITCODE
  } finally {
    Set-Location -LiteralPath $prevLocation
  }

  if ($texExit -ne 0) {
    $tail = ($texOutput | Select-Object -Last 30) -join "`n"
    Write-ErrorAndExit "lualatex のコンパイルに失敗しました (exit $texExit):`n$tail" 1
  }

  $pdfPath = Join-Path $workDir ($baseName + ".pdf")
  if (-not (Test-Path -LiteralPath $pdfPath -PathType Leaf)) {
    Write-ErrorAndExit "PDF が生成されませんでした: $pdfPath" 1
  }

  # Remove stale page SVGs if re-rendering into the same directory
  Get-ChildItem -LiteralPath $outputDir -Filter "page-*.svg" -File -ErrorAction SilentlyContinue | Remove-Item -Force

  $svgPattern = Join-Path $outputDir "page-%03p.svg"
  $svgOutput = & $dvisvgmCmd.Source `
    --pdf `
    --page=1- `
    --no-fonts `
    --exact-bbox `
    "-o" $svgPattern `
    $pdfPath 2>&1
  $svgExit = $LASTEXITCODE

  if ($svgExit -ne 0) {
    $tail = ($svgOutput | Select-Object -Last 20) -join "`n"
    Write-ErrorAndExit "dvisvgm のSVG変換に失敗しました (exit $svgExit):`n$tail" 1
  }

  $svgFiles = @(Get-ChildItem -LiteralPath $outputDir -Filter "page-*.svg" -File | Sort-Object Name)
  if ($svgFiles.Count -eq 0) {
    Write-ErrorAndExit "SVG ページが生成されませんでした。" 1
  }

  $pagesHtml = New-Object System.Text.StringBuilder
  for ($i = 0; $i -lt $svgFiles.Count; $i++) {
    $pageNum = $i + 1
    $svgName = [System.Net.WebUtility]::HtmlEncode($svgFiles[$i].Name)
    [void]$pagesHtml.AppendLine("      <figure class=`"page`">")
    [void]$pagesHtml.AppendLine("        <figcaption>Page $pageNum / $($svgFiles.Count)</figcaption>")
    [void]$pagesHtml.AppendLine("        <img src=`"$svgName`" alt=`"Page $pageNum`" />")
    [void]$pagesHtml.AppendLine("      </figure>")
  }

  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  $template = [System.IO.File]::ReadAllText($templatePath, $utf8NoBom)
  $encodedFileName = [System.Net.WebUtility]::HtmlEncode($fileName)

  $html = $template.Replace("{{FILE_NAME}}", $encodedFileName)
  $html = $html.Replace("{{PAGE_COUNT}}", [string]$svgFiles.Count)
  $html = $html.Replace("{{PAGES}}", $pagesHtml.ToString())

  [System.IO.File]::WriteAllText($OutputPath, $html, $utf8NoBom)
} finally {
  if (Test-Path -LiteralPath $workDir) {
    Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
