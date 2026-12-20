param(
  [Parameter(Position = 0)]
  [string]$InputPath
)

$ErrorActionPreference = "Stop"

function Write-ErrorAndExit([string]$Message, [int]$ExitCode = 1) {
  [Console]::Error.WriteLine($Message)
  exit $ExitCode
}

if ([string]::IsNullOrWhiteSpace($InputPath)) {
  Write-ErrorAndExit "Usage: render-preview.ps1 <input-dll-path>" 2
}

if (-not (Test-Path -LiteralPath $InputPath -PathType Leaf)) {
  Write-ErrorAndExit "Input file not found: $InputPath" 1
}

function Read-UInt16([byte[]]$Bytes, [int]$Offset) {
  if ($Offset -lt 0 -or ($Offset + 2) -gt $Bytes.Length) { return $null }
  return [System.BitConverter]::ToUInt16($Bytes, $Offset)
}

function Read-UInt32([byte[]]$Bytes, [int]$Offset) {
  if ($Offset -lt 0 -or ($Offset + 4) -gt $Bytes.Length) { return $null }
  return [System.BitConverter]::ToUInt32($Bytes, $Offset)
}

function Read-AsciiZ([byte[]]$Bytes, [int]$Offset, [int]$MaxLen = 512) {
  if ($Offset -lt 0 -or $Offset -ge $Bytes.Length) { return "" }
  $end = $Offset
  $limit = [Math]::Min($Bytes.Length, $Offset + $MaxLen)
  while ($end -lt $limit -and $Bytes[$end] -ne 0) {
    $end++
  }
  return [System.Text.Encoding]::ASCII.GetString($Bytes, $Offset, $end - $Offset)
}

function Resolve-RvaToOffset([uint32]$Rva, [object[]]$Sections) {
  foreach ($sec in $Sections) {
    $vStart = [uint64]$sec.VirtualAddress
    $vSpan = [uint64][Math]::Max([uint32]$sec.VirtualSize, [uint32]$sec.SizeOfRawData)
    if ($Rva -ge $vStart -and $Rva -lt ($vStart + $vSpan)) {
      $delta = [uint64]$Rva - $vStart
      if ($delta -lt [uint64]$sec.SizeOfRawData) {
        return [int]([uint64]$sec.PointerToRawData + $delta)
      }
      return -1
    }
  }
  return -1
}

function Get-MachineLabel([uint16]$Machine) {
  switch ($Machine) {
    0x014C { return "x86 (0x014C)" }
    0x8664 { return "x64 (0x8664)" }
    0xAA64 { return "ARM64 (0xAA64)" }
    0x01C4 { return "ARM Thumb-2 (0x01C4)" }
    0x0200 { return "IA64 (0x0200)" }
    default { return ("Unknown (0x{0:X4})" -f $Machine) }
  }
}

function Get-SubsystemLabel([uint16]$Subsystem) {
  switch ($Subsystem) {
    1 { return "Native (1)" }
    2 { return "Windows GUI (2)" }
    3 { return "Windows CUI (3)" }
    9 { return "Windows CE GUI (9)" }
    10 { return "EFI Application (10)" }
    14 { return "Xbox (14)" }
    default { return ("Subsystem ({0})" -f $Subsystem) }
  }
}

function Html([string]$Text) {
  if ($null -eq $Text) { return "" }
  return [System.Net.WebUtility]::HtmlEncode($Text)
}

$resolvedPath = (Resolve-Path -LiteralPath $InputPath).Path
$fileInfo = Get-Item -LiteralPath $resolvedPath
$bytes = [System.IO.File]::ReadAllBytes($resolvedPath)

if ($bytes.Length -lt 64) {
  Write-ErrorAndExit "PE ファイルとして小さすぎます: $resolvedPath" 1
}

$dosMagic = Read-UInt16 $bytes 0
if ($dosMagic -ne 0x5A4D) {
  Write-ErrorAndExit "有効な PE/DLL ファイルではありません（MZ ヘッダなし）: $resolvedPath" 1
}

$peOffset = [int](Read-UInt32 $bytes 0x3C)
if ($peOffset -lt 0 -or ($peOffset + 24) -gt $bytes.Length) {
  Write-ErrorAndExit "PE ヘッダオフセットが不正です: $resolvedPath" 1
}

$peSig = Read-UInt32 $bytes $peOffset
if ($peSig -ne 0x00004550) {
  Write-ErrorAndExit "有効な PE シグネチャ（PE\0\0）が見つかりません: $resolvedPath" 1
}

$coffOffset = $peOffset + 4
$machine = Read-UInt16 $bytes ($coffOffset + 0)
$numSections = Read-UInt16 $bytes ($coffOffset + 2)
$timeStamp = Read-UInt32 $bytes ($coffOffset + 4)
$optHeaderSize = Read-UInt16 $bytes ($coffOffset + 16)
$characteristics = Read-UInt16 $bytes ($coffOffset + 18)

$optOffset = $coffOffset + 20
if (($optOffset + $optHeaderSize) -gt $bytes.Length -or $optHeaderSize -lt 2) {
  Write-ErrorAndExit "Optional Header が不正です: $resolvedPath" 1
}

$optMagic = Read-UInt16 $bytes $optOffset
$isPe32Plus = ($optMagic -eq 0x020B)
$peFormatLabel = if ($isPe32Plus) { "PE32+ (64-bit)" } elseif ($optMagic -eq 0x010B) { "PE32 (32-bit)" } else { "Unknown (0x{0:X4})" -f $optMagic }

$subsystem = if ($optHeaderSize -ge 70) { Read-UInt16 $bytes ($optOffset + 68) } else { 0 }
$dataDirOffset = if ($isPe32Plus) { $optOffset + 112 } else { $optOffset + 96 }
$numRvaOffset = if ($isPe32Plus) { $optOffset + 108 } else { $optOffset + 92 }
$numRvaAndSizes = if (($numRvaOffset + 4) -le ($optOffset + $optHeaderSize)) { Read-UInt32 $bytes $numRvaOffset } else { 0 }

# Parse section headers
$sections = @()
$secTableOffset = $optOffset + $optHeaderSize
for ($i = 0; $i -lt $numSections; $i++) {
  $off = $secTableOffset + ($i * 40)
  if (($off + 40) -gt $bytes.Length) { break }
  $rawName = [System.Text.Encoding]::ASCII.GetString($bytes, $off, 8).TrimEnd([char]0)
  $sections += [pscustomobject]@{
    Name             = $rawName
    VirtualSize      = Read-UInt32 $bytes ($off + 8)
    VirtualAddress   = Read-UInt32 $bytes ($off + 12)
    SizeOfRawData    = Read-UInt32 $bytes ($off + 16)
    PointerToRawData = Read-UInt32 $bytes ($off + 20)
  }
}

# Timestamp
$epoch = [DateTimeOffset]::FromUnixTimeSeconds([int64]$timeStamp)
$timeStampText = if ($timeStamp -eq 0) { "0 (未設定/再現ビルド)" } else { $epoch.ToString("yyyy-MM-dd HH:mm:ss 'UTC'") + (" (0x{0:X8})" -f $timeStamp) }

# Characteristics flags
$charFlags = @()
if ($characteristics -band 0x0002) { $charFlags += "EXECUTABLE_IMAGE" }
if ($characteristics -band 0x0020) { $charFlags += "LARGE_ADDRESS_AWARE" }
if ($characteristics -band 0x0100) { $charFlags += "32BIT_MACHINE" }
if ($characteristics -band 0x2000) { $charFlags += "DLL" }
$charText = ("0x{0:X4}" -f $characteristics) + $(if ($charFlags.Count -gt 0) { " (" + ($charFlags -join ", ") + ")" } else { "" })

# Export Table (DataDirectory[0])
$internalDllName = ""
$exports = @()
if ($numRvaAndSizes -ge 1 -and ($dataDirOffset + 8) -le ($optOffset + $optHeaderSize)) {
  $exportRva = Read-UInt32 $bytes ($dataDirOffset + 0)
  $exportSize = Read-UInt32 $bytes ($dataDirOffset + 4)
  if ($exportRva -ne 0 -and $exportSize -gt 0) {
    $expOff = Resolve-RvaToOffset $exportRva $sections
    if ($expOff -ge 0 -and ($expOff + 40) -le $bytes.Length) {
      $nameRva = Read-UInt32 $bytes ($expOff + 12)
      $ordinalBase = Read-UInt32 $bytes ($expOff + 16)
      $numFunctions = Read-UInt32 $bytes ($expOff + 20)
      $numNames = Read-UInt32 $bytes ($expOff + 24)
      $addrOfFuncsRva = Read-UInt32 $bytes ($expOff + 28)
      $addrOfNamesRva = Read-UInt32 $bytes ($expOff + 32)
      $addrOfNameOrdsRva = Read-UInt32 $bytes ($expOff + 36)

      $nameOff = Resolve-RvaToOffset $nameRva $sections
      if ($nameOff -ge 0) {
        $internalDllName = Read-AsciiZ $bytes $nameOff
      }

      $namesByIndex = @{}
      $namesOff = Resolve-RvaToOffset $addrOfNamesRva $sections
      $ordsOff = Resolve-RvaToOffset $addrOfNameOrdsRva $sections
      if ($namesOff -ge 0 -and $ordsOff -ge 0) {
        for ($i = 0; $i -lt $numNames; $i++) {
          $nRva = Read-UInt32 $bytes ($namesOff + ($i * 4))
          $ordIdx = Read-UInt16 $bytes ($ordsOff + ($i * 2))
          if ($null -eq $nRva -or $null -eq $ordIdx) { break }
          $nOff = Resolve-RvaToOffset $nRva $sections
          if ($nOff -ge 0) {
            $fnName = Read-AsciiZ $bytes $nOff
            if (-not $namesByIndex.ContainsKey([int]$ordIdx)) {
              $namesByIndex[[int]$ordIdx] = $fnName
            }
          }
        }
      }

      $funcsOff = Resolve-RvaToOffset $addrOfFuncsRva $sections
      if ($funcsOff -ge 0) {
        for ($i = 0; $i -lt $numFunctions; $i++) {
          $fRva = Read-UInt32 $bytes ($funcsOff + ($i * 4))
          if ($null -eq $fRva) { break }
          if ($fRva -eq 0) { continue }
          $fnName = if ($namesByIndex.ContainsKey($i)) { $namesByIndex[$i] } else { "(ordinal only)" }
          $forwarder = ""
          if ($fRva -ge $exportRva -and $fRva -lt ($exportRva + $exportSize)) {
            $fwdOff = Resolve-RvaToOffset $fRva $sections
            if ($fwdOff -ge 0) {
              $forwarder = Read-AsciiZ $bytes $fwdOff
            }
          }
          $exports += [pscustomobject]@{
            Ordinal   = [uint32]($ordinalBase + $i)
            Name      = $fnName
            Rva       = ("0x{0:X8}" -f $fRva)
            Forwarder = $forwarder
          }
        }
      }
    }
  }
}

# Import Table (DataDirectory[1])
$imports = @()
if ($numRvaAndSizes -ge 2 -and ($dataDirOffset + 16) -le ($optOffset + $optHeaderSize)) {
  $importRva = Read-UInt32 $bytes ($dataDirOffset + 8)
  $importSize = Read-UInt32 $bytes ($dataDirOffset + 12)
  if ($importRva -ne 0 -and $importSize -gt 0) {
    $impOff = Resolve-RvaToOffset $importRva $sections
    if ($impOff -ge 0) {
      $idx = 0
      while (($impOff + (($idx + 1) * 20)) -le $bytes.Length -and $idx -lt 4096) {
        $entryOff = $impOff + ($idx * 20)
        $origFirstThunk = Read-UInt32 $bytes ($entryOff + 0)
        $dllNameRva = Read-UInt32 $bytes ($entryOff + 12)
        $firstThunk = Read-UInt32 $bytes ($entryOff + 16)
        if ($origFirstThunk -eq 0 -and $dllNameRva -eq 0 -and $firstThunk -eq 0) { break }

        $dllNameOff = Resolve-RvaToOffset $dllNameRva $sections
        $dllName = if ($dllNameOff -ge 0) { Read-AsciiZ $bytes $dllNameOff } else { "(unknown)" }

        $thunkRva = if ($origFirstThunk -ne 0) { $origFirstThunk } else { $firstThunk }
        $thunkOff = Resolve-RvaToOffset $thunkRva $sections
        $thunkCount = 0
        if ($thunkOff -ge 0) {
          $entrySize = if ($isPe32Plus) { 8 } else { 4 }
          $tIdx = 0
          while (($thunkOff + (($tIdx + 1) * $entrySize)) -le $bytes.Length -and $tIdx -lt 65536) {
            $tPos = $thunkOff + ($tIdx * $entrySize)
            $isZero = if ($isPe32Plus) {
              [System.BitConverter]::ToUInt64($bytes, $tPos) -eq 0
            } else {
              [System.BitConverter]::ToUInt32($bytes, $tPos) -eq 0
            }
            if ($isZero) { break }
            $thunkCount++
            $tIdx++
          }
        }

        $imports += [pscustomobject]@{
          DllName = $dllName
          Count   = $thunkCount
        }
        $idx++
      }
    }
  }
}

# FileVersionInfo
$ver = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($resolvedPath)

# Build HTML tables
$exportRows = New-Object System.Text.StringBuilder
if ($exports.Count -eq 0) {
  [void]$exportRows.AppendLine('<tr><td colspan="4" class="empty">エクスポート関数はありません</td></tr>')
} else {
  foreach ($exp in $exports) {
    [void]$exportRows.Append("<tr><td class=`"num`">$($exp.Ordinal)</td><td class=`"mono`">$(Html $exp.Name)</td><td class=`"mono`">$(Html $exp.Rva)</td><td class=`"mono muted`">$(Html $exp.Forwarder)</td></tr>`n")
  }
}

$importRows = New-Object System.Text.StringBuilder
if ($imports.Count -eq 0) {
  [void]$importRows.AppendLine('<tr><td colspan="2" class="empty">インポート DLL はありません</td></tr>')
} else {
  foreach ($imp in $imports) {
    [void]$importRows.Append("<tr><td class=`"mono`">$(Html $imp.DllName)</td><td class=`"num`">$($imp.Count)</td></tr>`n")
  }
}

$html = @"
<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>$(Html $fileInfo.Name)</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f7f9;
      --surface: #ffffff;
      --text: #111827;
      --muted: #6b7280;
      --border: #d1d5db;
      --accent: #2563eb;
      --row-hover: rgba(37, 99, 235, 0.06);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #181a1f;
        --surface: #22252b;
        --text: #e5e7eb;
        --muted: #9ca3af;
        --border: #374151;
        --accent: #60a5fa;
        --row-hover: rgba(96, 165, 250, 0.1);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px 20px 32px;
      background: var(--bg);
      color: var(--text);
      font-family: "Segoe UI", "Yu Gothic UI", sans-serif;
      font-size: 14px;
      line-height: 1.5;
    }
    .container { max-width: 1080px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
    header { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 8px; }
    h1 { margin: 0; font-size: 1.15rem; word-break: break-all; }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 0.78rem;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--muted);
    }
    section {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 12px 16px;
    }
    h2 { margin: 0 0 10px; font-size: 0.95rem; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .kv { display: grid; grid-template-columns: 180px 1fr; gap: 4px 12px; }
    .kv dt { color: var(--muted); font-size: 0.85rem; }
    .kv dd { margin: 0; word-break: break-all; }
    .filter-bar { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; }
    .filter-bar input {
      flex: 1;
      padding: 6px 10px;
      border: 1px solid var(--border);
      border-radius: 4px;
      background: var(--bg);
      color: var(--text);
      font-size: 0.88rem;
    }
    .table-wrap { overflow-x: auto; max-height: 460px; overflow-y: auto; border: 1px solid var(--border); border-radius: 4px; }
    table { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
    th, td { padding: 6px 10px; border-bottom: 1px solid var(--border); text-align: left; }
    th { position: sticky; top: 0; background: var(--surface); font-weight: 600; z-index: 1; }
    tbody tr:hover { background: var(--row-hover); }
    .mono { font-family: Consolas, "Cascadia Mono", monospace; }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    .muted { color: var(--muted); }
    .empty { text-align: center; color: var(--muted); padding: 14px; }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <h1>$(Html $fileInfo.Name)</h1>
      <span class="badge">$(Html (Get-MachineLabel $machine)) / $(Html $peFormatLabel)</span>
    </header>

    <section>
      <h2>基本情報</h2>
      <dl class="kv">
        <dt>ファイルサイズ</dt><dd>$($fileInfo.Length.ToString("N0")) bytes</dd>
        <dt>内部 DLL 名</dt><dd class="mono">$(Html $(if ($internalDllName) { $internalDllName } else { "-" }))</dd>
        <dt>アーキテクチャ</dt><dd>$(Html (Get-MachineLabel $machine))</dd>
        <dt>PE 形式</dt><dd>$(Html $peFormatLabel)</dd>
        <dt>サブシステム</dt><dd>$(Html (Get-SubsystemLabel $subsystem))</dd>
        <dt>タイムスタンプ</dt><dd class="mono">$(Html $timeStampText)</dd>
        <dt>セクション数</dt><dd>$numSections</dd>
        <dt>Characteristics</dt><dd class="mono">$(Html $charText)</dd>
      </dl>
    </section>

    <section>
      <h2>バージョン情報</h2>
      <dl class="kv">
        <dt>FileVersion</dt><dd>$(Html $(if ($ver.FileVersion) { $ver.FileVersion } else { "-" }))</dd>
        <dt>ProductVersion</dt><dd>$(Html $(if ($ver.ProductVersion) { $ver.ProductVersion } else { "-" }))</dd>
        <dt>ProductName</dt><dd>$(Html $(if ($ver.ProductName) { $ver.ProductName } else { "-" }))</dd>
        <dt>CompanyName</dt><dd>$(Html $(if ($ver.CompanyName) { $ver.CompanyName } else { "-" }))</dd>
        <dt>FileDescription</dt><dd>$(Html $(if ($ver.FileDescription) { $ver.FileDescription } else { "-" }))</dd>
        <dt>OriginalFilename</dt><dd class="mono">$(Html $(if ($ver.OriginalFilename) { $ver.OriginalFilename } else { "-" }))</dd>
      </dl>
    </section>

    <section>
      <h2><span>エクスポート関数一覧</span><span class="badge" id="export-count">$($exports.Count) 件</span></h2>
      <div class="filter-bar">
        <input id="export-filter" type="search" placeholder="関数名・Ordinal・Forwarder で絞り込み..." autocomplete="off">
      </div>
      <div class="table-wrap">
        <table id="export-table">
          <thead>
            <tr><th class="num" style="width:90px">Ordinal</th><th>関数名</th><th style="width:120px">RVA</th><th>Forwarder</th></tr>
          </thead>
          <tbody>
$($exportRows.ToString())
          </tbody>
        </table>
      </div>
    </section>

    <section>
      <h2><span>インポート DLL 一覧（依存関係）</span><span class="badge">$($imports.Count) 件</span></h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>DLL 名</th><th class="num" style="width:120px">インポート数</th></tr>
          </thead>
          <tbody>
$($importRows.ToString())
          </tbody>
        </table>
      </div>
    </section>
  </div>

  <script>
    (() => {
      const input = document.getElementById("export-filter");
      const countEl = document.getElementById("export-count");
      const rows = Array.from(document.querySelectorAll("#export-table tbody tr"));
      if (!input || rows.length === 0 || rows[0].querySelector(".empty")) return;
      input.addEventListener("input", () => {
        const q = input.value.trim().toLowerCase();
        let shown = 0;
        for (const row of rows) {
          const match = q.length === 0 || row.textContent.toLowerCase().includes(q);
          row.style.display = match ? "" : "none";
          if (match) shown += 1;
        }
        countEl.textContent = q.length === 0 ? rows.length + " 件" : shown + " / " + rows.length + " 件";
      });
    })();
  </script>
</body>
</html>
"@

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$outBytes = $utf8NoBom.GetBytes($html)
$stdout = [Console]::OpenStandardOutput()
$stdout.Write($outBytes, 0, $outBytes.Length)
$stdout.Flush()
