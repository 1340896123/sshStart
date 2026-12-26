param(
    [Parameter(Mandatory, Position = 0)]
    [ValidateSet('build', 'publish')]
    [string]$Action,
    [ValidatePattern('^[A-Za-z0-9_][A-Za-z0-9_.-]*$')]
    [string]$SshHost = 'fwd',
    [switch]$PackageOnly
)

$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/windows-release.ps1"
$root = Split-Path -Parent $PSScriptRoot
$package = Get-WindowsReleaseInfo
$releaseDir = $package.Directory
$version = $package.Version
$config = Get-Content -Raw -LiteralPath "$root/src-tauri/tauri.conf.json" | ConvertFrom-Json
$cargo = Get-Content -Raw -LiteralPath "$root/src-tauri/Cargo.toml"
$cargoVersion = [regex]::Match($cargo, '(?m)^version\s*=\s*"([^"]+)"').Groups[1].Value
if ($version -cne $config.version -or $cargoVersion -cne $version) {
    throw "版本号不一致。package.json 为 $version，tauri.conf.json 为 $($config.version)，Cargo.toml 为 $cargoVersion。"
}
$exe = "sshStar_$($version)_x64-setup.exe"
$msi = "sshStar_$($version)_x64_en-US.msi"
$zip = "sshStar_$($version)_windows_x64.zip"

function Build-Installers {
    # 桌面网页资源单独编译到 target/windows-frontend。
    $env:CARGO_TARGET_DIR = Join-Path $root 'src-tauri/target'
    $env:CARGO_INCREMENTAL = '0'
    if (!$env:RUSTFLAGS) { $env:RUSTFLAGS = '-C lto=off -C embed-bitcode=no' }
    if (!$env:CARGO_BUILD_JOBS) { $env:CARGO_BUILD_JOBS = '4' }
    $target = 'x86_64-pc-windows-msvc'
    $bundle = Join-Path $env:CARGO_TARGET_DIR "$target/release/bundle"
    $options = @('--target', $target, '--config', 'src-tauri/tauri.build-win.json')

    npm.cmd run tauri build -- @options --bundles nsis
    if ($LASTEXITCODE) { throw "Tauri 构建 NSIS 安装包失败，退出码 $LASTEXITCODE。" }
    # MSI 和 EXE 使用同一份桌面程序。
    npm.cmd run tauri bundle -- @options --bundles msi
    if ($LASTEXITCODE -and (Test-Path "$env:LOCALAPPDATA/tauri/WixTools314/light.exe")) {
        & "$PSScriptRoot/fix-wix-light.cmd"
        if ($LASTEXITCODE) { throw "运行 fix-wix-light.cmd 失败，退出码 $LASTEXITCODE。" }
        npm.cmd run tauri bundle -- @options --bundles msi
    }
    if ($LASTEXITCODE) { throw "Tauri 打包 MSI 失败，退出码 $LASTEXITCODE。" }

    $installers = @("$bundle/nsis/$exe", "$bundle/msi/$msi")
    foreach ($path in $installers) {
        if ((Get-Item -LiteralPath $path).Length -le 0) { throw "安装包 $path 是空文件。" }
    }
    New-Item -ItemType Directory -Force -Path $releaseDir | Out-Null
    Copy-Item -LiteralPath $installers -Destination $releaseDir -Force
    Write-Host "安装包已生成 $releaseDir\$exe 和 $releaseDir\$msi"
}

function Get-ReleaseAsset([string]$Name) {
    $file = Get-Item -LiteralPath (Join-Path $releaseDir $Name)
    if ($file.Length -le 0) { throw "发布文件 $($file.FullName) 是空文件。" }
    [ordered]@{
        name = $Name
        size = $file.Length
        sha256 = Get-InstallerSha256 $file.FullName
    }
}

function Publish-Installers {
    # ZIP 只收录本次构建的两个安装包。
    Compress-Archive -LiteralPath "$releaseDir/$exe", "$releaseDir/$msi" -DestinationPath "$releaseDir/$zip" -CompressionLevel Optimal -Force
    $release = [ordered]@{
        version = $version
        date = [DateTime]::UtcNow.ToString('yyyy-MM-dd')
        url = 'https://github.com/1340896123/sshStart/releases'
        exe = Get-ReleaseAsset $exe
        msi = Get-ReleaseAsset $msi
        zip = Get-ReleaseAsset $zip
    }
    $release | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath "$releaseDir/release.json" -Encoding ascii
    # 使用 LF，避免 Linux 上的 sha256sum 将回车识别为文件名的一部分。
    @($release.exe, $release.msi, $release.zip) | ForEach-Object {
        "$($_.sha256)  $($_.name)`n"
    } | Set-Content -LiteralPath "$releaseDir/SHA256SUMS.txt" -Encoding ascii -NoNewline
    Write-Host "压缩包已生成 $releaseDir\$zip"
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
