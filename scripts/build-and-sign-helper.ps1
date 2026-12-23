<#
.SYNOPSIS
    Deterministic build, Authenticode code-signing, and verification workflow for GuestInputUnlock.exe.

.DESCRIPTION
    Compiles src\sc2\native\GuestInputUnlock.cs with Microsoft's built-in 64-bit csc.exe
    (/platform:x64 /optimize+), optionally signs it with an Authenticode certificate
    (PFX file, Windows Cert Store thumbprint such as Certum SimplySign/EV token, or Microsoft Azure
    Trusted Signing), timestamps it via RFC 3161 SHA-256, and verifies the resulting signature.

    NOTE: Windows 11 Smart App Control (SAC) requires a certificate chaining to a Microsoft-trusted
    root CA (e.g., SignPath Foundation free OSS signing, Microsoft Azure Trusted Signing, or
    Certum/DigiCert/Sectigo code-signing certificate). Self-signed certs are NOT trusted by SAC.

.EXAMPLE
    # Build only (unsigned, deterministic PE with VersionInfo metadata)
    .\scripts\build-and-sign-helper.ps1 -NoSign

.EXAMPLE
    # Verify an already-signed GuestInputUnlock.exe (e.g., after SignPath CI signing)
    .\scripts\build-and-sign-helper.ps1 -VerifyOnly

.EXAMPLE
    # Build and sign using a PFX code-signing certificate
    .\scripts\build-and-sign-helper.ps1 -PfxPath C:\certs\codesign.pfx -PfxPassword $env:PFX_PASS

.EXAMPLE
    # Build and sign using a Windows Cert Store certificate thumbprint (Certum SimplySign / USB token)
    .\scripts\build-and-sign-helper.ps1 -CertThumbprint "ABCDEF1234567890..."

.EXAMPLE
    # Build and sign using Microsoft Azure Trusted Signing
    .\scripts\build-and-sign-helper.ps1 -TrustedSigningMetadataJson .\metadata.json -DlibPath .\Azure.CodeSigning.Dlib.dll
#>
[CmdletBinding()]
param(
    [switch]$NoSign,
    [switch]$VerifyOnly,
    [string]$PfxPath = '',
    [string]$PfxPassword = '',
    [string]$CertThumbprint = '',
    [string]$TrustedSigningMetadataJson = '',
    [string]$DlibPath = '',
    [string]$TimestampUrl = 'http://timestamp.digicert.com'
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$nativeDir = Join-Path $repoRoot 'src\sc2\native'
$csPath = Join-Path $nativeDir 'GuestInputUnlock.cs'
$exePath = Join-Path $nativeDir 'GuestInputUnlock.exe'
$cscPath = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'

function Find-SignTool {
    $cmd = Get-Command 'signtool.exe' -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $kits = Get-ChildItem 'C:\Program Files (x86)\Windows Kits\10\bin\*\x64\signtool.exe' -ErrorAction SilentlyContinue |
        Sort-Object FullName | Select-Object -Last 1
    if ($kits) { return $kits.FullName }
    return $null
}

function Show-Verification([string]$TargetExe) {
    if (-not (Test-Path $TargetExe)) {
        throw "Helper binary not found: $TargetExe"
    }
    $hash = (Get-FileHash -Algorithm SHA256 -Path $TargetExe).Hash
    $ver = (Get-Item $TargetExe).VersionInfo
    $sig = Get-AuthenticodeSignature -FilePath $TargetExe

    Write-Host ''
    Write-Host '=== GuestInputUnlock.exe Verification ===' -ForegroundColor Cyan
    Write-Host "Path         : $TargetExe"
    Write-Host "Size         : $((Get-Item $TargetExe).Length) bytes"
    Write-Host "SHA-256      : $hash"
    Write-Host "Product      : $($ver.ProductName) ($($ver.FileVersion))"
    Write-Host "Description  : $($ver.FileDescription)"
    Write-Host "Sig Status   : $($sig.Status)"
    if ($sig.SignerCertificate) {
        Write-Host "Signer       : $($sig.SignerCertificate.Subject)"
        Write-Host "Issuer       : $($sig.SignerCertificate.Issuer)"
        Write-Host "Thumbprint   : $($sig.SignerCertificate.Thumbprint)"
        Write-Host "NotAfter     : $($sig.SignerCertificate.NotAfter)"
    }
    if ($sig.TimeStamperCertificate) {
        Write-Host "Timestamped  : Yes ($($sig.TimeStamperCertificate.Subject))"
    } else {
        Write-Host 'Timestamped  : No'
    }

    $signTool = Find-SignTool
    if ($signTool -and $sig.Status -eq 'Valid') {
        Write-Host 'Running signtool verify /pa ...' -ForegroundColor Gray
        & $signTool verify /pa /v $TargetExe
        if ($LASTEXITCODE -ne 0) {
            throw "signtool verify /pa failed with exit code $LASTEXITCODE"
        }
    }

    if ($VerifyOnly -and $sig.Status -ne 'Valid') {
        throw "Verification failed: signature status is $($sig.Status) ($($sig.StatusMessage))"
    }
}

if ($VerifyOnly) {
    Show-Verification -TargetExe $exePath
    exit 0
}

if (-not (Test-Path $csPath)) {
    throw "Source file not found: $csPath"
}
if (-not (Test-Path $cscPath)) {
    throw ".NET Framework x64 csc.exe not found at $cscPath"
}

Write-Host "Compiling $csPath -> $exePath ..." -ForegroundColor Cyan
& $cscPath /nologo /platform:x64 /optimize+ "/out:$exePath" $csPath
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $exePath)) {
    throw "csc.exe compilation failed with exit code $LASTEXITCODE"
}

if (-not $NoSign) {
    $signTool = Find-SignTool

    if ($TrustedSigningMetadataJson) {
        if (-not $signTool) { throw 'signtool.exe (Windows 10/11 SDK) is required for Azure Trusted Signing.' }
        if (-not $DlibPath -or -not (Test-Path $DlibPath)) { throw "Azure.CodeSigning.Dlib.dll not found at: $DlibPath" }
        $tsUrl = if ($TimestampUrl -eq 'http://timestamp.digicert.com') { 'http://timestamp.acs.microsoft.com' } else { $TimestampUrl }
        Write-Host 'Signing with Microsoft Azure Trusted Signing...' -ForegroundColor Cyan
        & $signTool sign /v /fd SHA256 /tr $tsUrl /td SHA256 /dlib $DlibPath /dmdf $TrustedSigningMetadataJson $exePath
        if ($LASTEXITCODE -ne 0) { throw "signtool Azure Trusted Signing failed ($LASTEXITCODE)" }
    } elseif ($PfxPath) {
        if (-not (Test-Path $PfxPath)) { throw "PFX file not found: $PfxPath" }
        if ($signTool) {
            Write-Host "Signing with signtool.exe (PFX: $PfxPath)..." -ForegroundColor Cyan
            $stArgs = @('sign', '/v', '/fd', 'SHA256', '/tr', $TimestampUrl, '/td', 'SHA256', '/f', $PfxPath)
            if ($PfxPassword) { $stArgs += @('/p', $PfxPassword) }
            $stArgs += $exePath
            & $signTool @stArgs
            if ($LASTEXITCODE -ne 0) { throw "signtool PFX signing failed ($LASTEXITCODE)" }
        } else {
            Write-Host "Signing with Set-AuthenticodeSignature (PFX: $PfxPath)..." -ForegroundColor Cyan
            $secPwd = if ($PfxPassword) { ConvertTo-SecureString $PfxPassword -AsPlainText -Force } else { $null }
            $cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($PfxPath, $secPwd)
            $res = Set-AuthenticodeSignature -FilePath $exePath -Certificate $cert -HashAlgorithm SHA256 -TimestampServer $TimestampUrl
            if ($res.Status -ne 'Valid') { throw "Set-AuthenticodeSignature failed: $($res.Status) $($res.StatusMessage)" }
        }
    } elseif ($CertThumbprint) {
        $cleanThumb = ($CertThumbprint -replace '\s+', '').ToUpperInvariant()
        if ($signTool) {
            Write-Host "Signing with signtool.exe (Cert Store SHA1: $cleanThumb)..." -ForegroundColor Cyan
            & $signTool sign /v /fd SHA256 /tr $TimestampUrl /td SHA256 /sha1 $cleanThumb $exePath
            if ($LASTEXITCODE -ne 0) { throw "signtool Cert Store signing failed ($LASTEXITCODE)" }
        } else {
            Write-Host "Signing with Set-AuthenticodeSignature (Cert Store: $cleanThumb)..." -ForegroundColor Cyan
            $cert = Get-ChildItem "Cert:\CurrentUser\My\$cleanThumb" -ErrorAction SilentlyContinue
            if (-not $cert) { $cert = Get-ChildItem "Cert:\LocalMachine\My\$cleanThumb" -ErrorAction SilentlyContinue }
            if (-not $cert) { throw "Certificate thumbprint $cleanThumb not found in CurrentUser\My or LocalMachine\My." }
            $res = Set-AuthenticodeSignature -FilePath $exePath -Certificate $cert -HashAlgorithm SHA256 -TimestampServer $TimestampUrl
            if ($res.Status -ne 'Valid') { throw "Set-AuthenticodeSignature failed: $($res.Status) $($res.StatusMessage)" }
        }
    } else {
        Write-Warning 'No signing parameters supplied (-PfxPath, -CertThumbprint, or -TrustedSigningMetadataJson). Built unsigned binary.'
    }
}

Show-Verification -TargetExe $exePath
