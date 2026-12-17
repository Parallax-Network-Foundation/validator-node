param([Parameter(Mandatory = $true)][string]$FilePath)

$ErrorActionPreference = "Stop"

$toolPath = if ($env:CODE_SIGN_TOOL_PATH) { $env:CODE_SIGN_TOOL_PATH } else { "C:\CodeSignTool" }

$u = [Environment]::GetEnvironmentVariable("SSL_USERNAME", "User")
$p = [Environment]::GetEnvironmentVariable("SSL_PASSWORD", "User")
$c = [Environment]::GetEnvironmentVariable("SSL_CREDENTIAL_ID", "User")
$t = [Environment]::GetEnvironmentVariable("SSL_TOTP_SECRET", "User")

if (-not $u -or -not $p -or -not $c -or -not $t) {
    Write-Error "Missing SSL signing variables: SSL_USERNAME, SSL_PASSWORD, SSL_CREDENTIAL_ID, SSL_TOTP_SECRET."
    exit 1
}

$javaDir = Get-ChildItem -Path $toolPath -Directory -Filter "jdk*" | Select-Object -First 1
if (-not $javaDir) { Write-Error "Java runtime not found under $toolPath"; exit 1 }
$java = Join-Path $javaDir.FullName "bin\java.exe"

$jar = Get-ChildItem -Path (Join-Path $toolPath "jar") -Filter "code_sign_tool-*.jar" | Select-Object -First 1
if (-not $jar) { Write-Error "CodeSignTool jar not found under $toolPath\jar"; exit 1 }

$argf = Join-Path $env:TEMP ("esigner_" + [guid]::NewGuid().ToString("N") + ".txt")
[System.IO.File]::WriteAllLines($argf, [string[]]@(
    "-username=$u",
    "-password=$p",
    "-credential_id=$c",
    "-totp_secret=$t",
    "-override"
))

$output = ""
try {
    Push-Location $toolPath
    $output = & $java -jar $jar.FullName sign "@$argf" "-input_file_path=$FilePath" 2>&1 | Out-String
}
finally {
    Pop-Location
    Remove-Item $argf -Force -ErrorAction SilentlyContinue
}

Write-Host $output.Trim()

if ($output -notmatch "Code signed successfully") {
    Write-Error "CodeSignTool did not confirm signing for: $FilePath"
    exit 1
}

Write-Host "Signed: $FilePath"
