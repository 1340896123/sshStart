param(
    [ValidatePattern('^[A-Za-z0-9_][A-Za-z0-9_.-]*$')]
    [string]$SshHost = 'fwd',
    [switch]$SkipReleaseSync,
    [switch]$WindowsRelease,
    [switch]$PackageOnly
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
if ($WindowsRelease) { . "$projectRoot/scripts/installer-hash.ps1" }
$releaseId = [DateTime]::UtcNow.ToString("yyyyMMdd'T'HHmmss'Z'") + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
$outputRoot = Join-Path $projectRoot 'output/website-deploy'
$archive = Join-Path $outputRoot ($releaseId + '.tar.gz')
$remotePrefix = '/tmp/sshstar-website-' + $releaseId

function Assert-Command([string]$Step) {
    if ($LASTEXITCODE -ne 0) { throw "$Step failed with exit code $LASTEXITCODE" }
}

Push-Location $projectRoot
try {
    if (!(Test-Path 'website/node_modules/.bin/vite.cmd')) {
        npm --prefix website ci
        Assert-Command 'Website dependency installation'
    }
    if (!$WindowsRelease -and !$SkipReleaseSync) {
        npm --prefix website run release:sync
        Assert-Command 'Release asset verification'
    }
    if ($WindowsRelease) {
        # Only this build reads the direct Windows release. Keep the tracked GitHub metadata intact.
        npm.cmd --prefix website run build -- --mode windows
        Assert-Command 'Windows download page build'
        $downloads = Join-Path $projectRoot 'website/dist/downloads'
        $release = Get-Content -Raw -LiteralPath 'website/dist/release.json' | ConvertFrom-Json
        if (!$release.zip) { throw 'Missing Windows ZIP metadata.' }
        # Vite also copies public/downloads from prior GitHub builds, if present.
        if (Test-Path -LiteralPath $downloads) { Remove-Item -LiteralPath $downloads -Recurse -Force }
        New-Item -ItemType Directory -Path $downloads | Out-Null
        foreach ($asset in @($release.exe, $release.msi, $release.zip)) {
            if ($asset.name -cnotmatch '^[A-Za-z0-9_.-]+\.(exe|msi|zip)$') { throw 'Invalid release filename.' }
            $source = Join-Path "$projectRoot/dist" $asset.name
            if ((Get-Item -LiteralPath $source).Length -ne $asset.size -or
                (Get-InstallerSha256 $source) -ne $asset.sha256) {
                throw "Release file changed during packaging: $($asset.name)"
            }
            Copy-Item -LiteralPath $source -Destination $downloads
        }
        Copy-Item -LiteralPath 'dist/SHA256SUMS.txt' -Destination $downloads
    }
    else {
        npm run build:website
        Assert-Command 'Website build'
    }
    New-Item -ItemType Directory -Force -Path $outputRoot | Out-Null
    tar -czf $archive -C website/dist .
    Assert-Command 'Website packaging'
    if ($PackageOnly) {
        Write-Output "Website archive ready: $archive"
        return
    }
    scp -o BatchMode=yes $archive "${SshHost}:${remotePrefix}.tar.gz"
    Assert-Command 'Website upload'
    scp -o BatchMode=yes deploy/install-website.py "${SshHost}:${remotePrefix}.py"
    Assert-Command 'Installer upload'
    scp -o BatchMode=yes deploy/sshstar-website.Caddyfile "${SshHost}:${remotePrefix}.Caddyfile"
    Assert-Command 'Caddy snippet upload'
    ssh -o BatchMode=yes $SshHost "python3 '${remotePrefix}.py' '${remotePrefix}.tar.gz' '${remotePrefix}.Caddyfile' '$releaseId'"
    Assert-Command 'Remote website installation'
    Write-Output "Website release deployed: $releaseId"
    if ($WindowsRelease) {
        $url = "https://sshstar.123756.xyz/downloads/$($release.zip.name)?v=$($release.zip.sha256)"
        $download = Join-Path $outputRoot "$releaseId.verify.zip"
        try {
            Invoke-WebRequest -Uri $url -UseBasicParsing -OutFile $download -TimeoutSec 180
            if ((Get-InstallerSha256 $download) -ne $release.zip.sha256) {
                throw 'The live ZIP does not match the local release.'
            }
            Write-Output "Verified Windows download: $url"
        }
        finally {
            if (Test-Path -LiteralPath $download) { Remove-Item -LiteralPath $download }
        }
    }
    else { Write-Output 'Verify HTTPS and downloads at https://sshstar.123756.xyz/' }
}
finally {
    Pop-Location
}
