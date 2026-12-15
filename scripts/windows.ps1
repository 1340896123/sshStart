param(
    [Parameter(Mandatory, Position = 0)]
    [ValidateSet('build', 'publish')]
    [string]$Action,
    [ValidatePattern('^[A-Za-z0-9_][A-Za-z0-9_.-]*$')]
    [string]$SshHost = 'fwd',
    [switch]$PackageOnly
)

$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/installer-hash.ps1"
$root = Split-Path -Parent $PSScriptRoot
$dist = Join-Path $root 'dist'
$version = (Get-Content -Raw -LiteralPath "$root/package.json" | ConvertFrom-Json).version
$config = Get-Content -Raw -LiteralPath "$root/src-tauri/tauri.conf.json" | ConvertFrom-Json
$cargo = Get-Content -Raw -LiteralPath "$root/src-tauri/Cargo.toml"
$cargoVersion = [regex]::Match($cargo, '(?m)^version\s*=\s*"([^"]+)"').Groups[1].Value
if ($version -notmatch '^\d+\.\d+\.\d+$' -or $version -cne $config.version -or
    $cargoVersion -cne $version) {
    throw 'Check the versions in package.json, tauri.conf.json and Cargo.toml.'
}
$exe = "sshStar_$($version)_x64-setup.exe"
$msi = "sshStar_$($version)_x64_en-US.msi"
$zip = "sshStar_$($version)_windows_x64.zip"

function Build-Installers {
    # Keep the web assets outside dist so previous installers never enter the app.
    $env:CARGO_TARGET_DIR = Join-Path $root 'src-tauri/target'
    $env:CARGO_INCREMENTAL = '0'
    if (!$env:RUSTFLAGS) { $env:RUSTFLAGS = '-C lto=off -C embed-bitcode=no' }
    if (!$env:CARGO_BUILD_JOBS) { $env:CARGO_BUILD_JOBS = '4' }
    $target = 'x86_64-pc-windows-msvc'
    $bundle = Join-Path $env:CARGO_TARGET_DIR "$target/release/bundle"
    $options = @('--target', $target, '--config', 'src-tauri/tauri.build-win.json')

    npm.cmd run tauri build -- @options --bundles nsis
    if ($LASTEXITCODE) { throw 'Windows NSIS build failed.' }
    # Package the same compiled binary as MSI, as in publish-windows.yml.
    npm.cmd run tauri bundle -- @options --bundles msi
    if ($LASTEXITCODE -and (Test-Path "$env:LOCALAPPDATA/tauri/WixTools314/light.exe")) {
        & "$PSScriptRoot/fix-wix-light.cmd"
        if ($LASTEXITCODE) { throw 'WiX compatibility fix failed.' }
        npm.cmd run tauri bundle -- @options --bundles msi
    }
    if ($LASTEXITCODE) { throw 'Windows MSI build failed.' }

    $installers = @("$bundle/nsis/$exe", "$bundle/msi/$msi")
    foreach ($path in $installers) {
        if ((Get-Item -LiteralPath $path).Length -le 0) { throw "Empty installer: $path" }
    }
    New-Item -ItemType Directory -Force -Path $dist | Out-Null
    Copy-Item -LiteralPath $installers -Destination $dist -Force
    Write-Host "Built $dist\$exe and $dist\$msi"
}

function Get-ReleaseAsset([string]$Name) {
    $file = Get-Item -LiteralPath (Join-Path $dist $Name)
    if ($file.Length -le 0) { throw "Empty release file: $Name" }
    [ordered]@{
        name = $Name
        size = $file.Length
        sha256 = Get-InstallerSha256 $file.FullName
    }
}

function Publish-Installers {
    # Never archive the entire dist directory; it may contain other versions.
    Compress-Archive -LiteralPath "$dist/$exe", "$dist/$msi" -DestinationPath "$dist/$zip" -CompressionLevel Optimal -Force
    $release = [ordered]@{
        version = $version
        date = [DateTime]::UtcNow.ToString('yyyy-MM-dd')
        url = 'https://github.com/1340896123/sshStart/releases'
        exe = Get-ReleaseAsset $exe
        msi = Get-ReleaseAsset $msi
        zip = Get-ReleaseAsset $zip
    }
    $release | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath "$dist/release.json" -Encoding ascii
    @($release.exe, $release.msi, $release.zip) | ForEach-Object {
        "$($_.sha256)  $($_.name)"
    } | Set-Content -LiteralPath "$dist/SHA256SUMS.txt" -Encoding ascii
    Write-Host "Packaged $dist\$zip"
    & "$root/deploy/deploy-website.ps1" -SshHost $SshHost -WindowsRelease -PackageOnly:$PackageOnly
}

Push-Location $root
try {
    if ($Action -eq 'build') { Build-Installers }
    else { Publish-Installers }
}
finally {
    Pop-Location
}
