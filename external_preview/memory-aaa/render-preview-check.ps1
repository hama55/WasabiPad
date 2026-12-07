# Feature: AAA input is rendered as an HTML preview via in-memory stdout output.
# Scenario: The renderer writes escaped UTF-8 HTML directly to stdout without creating output files.
# Given: A temporary .aaa file contains Japanese text and HTML-like unsafe text.
# When: The renderer CLI receives only the input path.
# Then: stdout contains valid UTF-8 HTML with the unsafe text escaped and no extra files are created.
$ErrorActionPreference = 'Stop'
$temporaryDirectory = Join-Path ([System.IO.Path]::GetTempPath()) "wasabipad external preview memory-aaa check $([guid]::NewGuid().ToString('N'))"
$exitCode = 0

try {
    New-Item -ItemType Directory -Path $temporaryDirectory | Out-Null
    $inputPath = Join-Path $temporaryDirectory 'unsafe.aaa'
    [System.IO.File]::WriteAllText(
        $inputPath,
        "日本語テキスト <script>alert('x')</script> &",
        [System.Text.UTF8Encoding]::new($false)
    )

    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = 'powershell.exe'
    $psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'render-preview.ps1')`" `"$inputPath`""
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8

    $proc = [System.Diagnostics.Process]::Start($psi)
    $html = $proc.StandardOutput.ReadToEnd()
    $stderr = $proc.StandardError.ReadToEnd()
    $proc.WaitForExit()

    if ($proc.ExitCode -ne 0) {
        throw "Renderer failed with exit code $($proc.ExitCode): $stderr"
    }
    if (-not $html.Contains('日本語テキスト')) {
        throw 'Expected UTF-8 Japanese text was not found in stdout.'
    }
    if (-not $html.Contains("&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt; &amp;")) {
        throw 'Expected escaped HTML was not found in stdout.'
    }
    if ($html.Contains("<script>alert('x')</script>")) {
        throw 'The input was not escaped as HTML.'
    }
    $files = @(Get-ChildItem -LiteralPath $temporaryDirectory)
    if ($files.Count -ne 1) {
        throw "Unexpected files were created in temporary directory: $($files.Name -join ', ')"
    }

    Write-Host 'Scenario passed: escaped UTF-8 HTML was written directly to stdout without creating output files.'
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    $exitCode = 1
} finally {
    if (Test-Path -LiteralPath $temporaryDirectory) {
        Remove-Item -LiteralPath $temporaryDirectory -Recurse -Force
    }
}

exit $exitCode
