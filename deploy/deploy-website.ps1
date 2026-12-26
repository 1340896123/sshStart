param(
    [ValidatePattern('^[A-Za-z0-9_][A-Za-z0-9_.-]*$')]
    [string]$SshHost = 'fwd',
    [switch]$SkipReleaseSync,
    [switch]$WindowsRelease,
    [switch]$ReuseLiveDownloads,
    [switch]$PackageOnly
)

$ErrorActionPreference = 'Stop'
if ($ReuseLiveDownloads -and ($WindowsRelease -or $SkipReleaseSync -or $PackageOnly)) {
    throw '复用线上安装包时，脚本需要连接官网服务器并完成部署。'
}
$projectRoot = Split-Path -Parent $PSScriptRoot
if ($WindowsRelease) { . "$projectRoot/scripts/windows-release.ps1" }
$releaseId = [DateTime]::UtcNow.ToString("yyyyMMdd'T'HHmmss'Z'") + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
$outputRoot = Join-Path $projectRoot 'output/website-deploy'
# 对应官网 Vite 的 outDir，发布压缩包保存在站点目录外。
$siteRoot = Join-Path $outputRoot 'site'
$archive = Join-Path $outputRoot ($releaseId + '.tar.gz')
$remotePrefix = '/tmp/sshstar-website-' + $releaseId

function Assert-Command([string]$Step) {
    if ($LASTEXITCODE -ne 0) { throw "$Step，退出码 $LASTEXITCODE。" }
}

function Build-ReleaseWebsite([string]$Mode, [string]$ReleaseFile) {
    $previousReleaseFile = $env:SSHSTAR_WEBSITE_RELEASE_FILE
    try {
        $env:SSHSTAR_WEBSITE_RELEASE_FILE = $ReleaseFile
        npm.cmd --prefix website run build -- --mode $Mode
        Assert-Command "使用 $ReleaseFile 构建官网失败"
    }
    finally {
        $env:SSHSTAR_WEBSITE_RELEASE_FILE = $previousReleaseFile
    }
}

Push-Location $projectRoot
try {
    New-Item -ItemType Directory -Force -Path $outputRoot | Out-Null
    if (!(Test-Path 'website/node_modules/.bin/vite.cmd')) {
        npm --prefix website ci
        Assert-Command '安装官网依赖失败'
    }
    if (!$WindowsRelease -and !$SkipReleaseSync -and !$ReuseLiveDownloads) {
        npm --prefix website run release:sync
        Assert-Command '从 GitHub 同步并校验安装包失败'
    }
    if ($WindowsRelease) {
        $releaseDir = (Get-WindowsReleaseInfo).Directory
        Build-ReleaseWebsite 'windows' (Join-Path $releaseDir 'release.json')
        $downloads = Join-Path $siteRoot 'downloads'
        $release = Get-Content -Raw -LiteralPath "$siteRoot/release.json" | ConvertFrom-Json
        if (!$release.zip) { throw "$siteRoot/release.json 缺少 Windows ZIP 信息。" }
        # Vite 会复制 public/downloads 中的 GitHub 缓存，发布时只保留本次安装包。
        if (Test-Path -LiteralPath $downloads) { Remove-Item -LiteralPath $downloads -Recurse -Force }
        New-Item -ItemType Directory -Path $downloads | Out-Null
        foreach ($asset in @($release.exe, $release.msi, $release.zip)) {
            if ($asset.name -cnotmatch '^[A-Za-z0-9_.-]+\.(exe|msi|zip)$') { throw "安装包文件名无效 $($asset.name)" }
            $source = Join-Path $releaseDir $asset.name
            if ((Get-Item -LiteralPath $source).Length -ne $asset.size -or
                (Get-InstallerSha256 $source) -ne $asset.sha256) {
                throw "$source 的大小或 SHA-256 与发布记录不一致。"
            }
            Copy-Item -LiteralPath $source -Destination $downloads
        }
        Copy-Item -LiteralPath "$releaseDir/SHA256SUMS.txt" -Destination $downloads
    }
    elseif ($ReuseLiveDownloads) {
        $liveRelease = ssh -o BatchMode=yes -o ConnectTimeout=10 $SshHost 'cat /var/www/sshstar/current/release.json'
        Assert-Command '读取线上安装包信息失败'
        $releaseFile = Join-Path $outputRoot "$releaseId.release.json"
        try {
            $liveRelease | Set-Content -LiteralPath $releaseFile -Encoding utf8
            Build-ReleaseWebsite 'fwd' $releaseFile
        }
        finally {
            if (Test-Path -LiteralPath $releaseFile) { Remove-Item -LiteralPath $releaseFile }
        }
    }
    else {
        npm run build:website
        Assert-Command '构建官网失败'
    }
    $tarOptions = @()
    # 官网服务器会从当前发布目录复用已校验的安装包。
    if ($ReuseLiveDownloads) { $tarOptions += '--exclude=./downloads' }
    tar @tarOptions -czf $archive -C $siteRoot .
    Assert-Command "打包官网目录 $siteRoot 失败"
    if ($PackageOnly) {
        Write-Output "官网部署包已生成 $archive"
        return
    }
    scp -o BatchMode=yes $archive "${SshHost}:${remotePrefix}.tar.gz"
    Assert-Command "上传官网部署包 $archive 到 $SshHost 失败"
    scp -o BatchMode=yes deploy/install-website.py "${SshHost}:${remotePrefix}.py"
    Assert-Command "上传部署脚本到 $SshHost 失败"
    scp -o BatchMode=yes deploy/sshstar-website.Caddyfile "${SshHost}:${remotePrefix}.Caddyfile"
    Assert-Command "上传 Caddy 配置到 $SshHost 失败"
    $installCommand = "python3 '${remotePrefix}.py' '${remotePrefix}.tar.gz' '${remotePrefix}.Caddyfile' '$releaseId'"
    if ($ReuseLiveDownloads) { $installCommand += ' --reuse-live-downloads' }
    ssh -o BatchMode=yes $SshHost $installCommand
    Assert-Command "在 $SshHost 安装官网版本 $releaseId 失败"
    Write-Output "官网已发布 $releaseId"
    if ($WindowsRelease) {
        $url = "https://sshstar.123756.xyz/downloads/$($release.zip.name)?v=$($release.zip.sha256)"
        $download = Join-Path $outputRoot "$releaseId.verify.zip"
        try {
            Invoke-WebRequest -Uri $url -UseBasicParsing -OutFile $download -TimeoutSec 180
            if ((Get-InstallerSha256 $download) -ne $release.zip.sha256) {
                throw "官网下载的 ZIP 与 $releaseDir 中的文件 SHA-256 不一致。"
            }
            Write-Output "已验证 Windows 下载文件 $url"
        }
        finally {
            if (Test-Path -LiteralPath $download) { Remove-Item -LiteralPath $download }
        }
    }
    else { Write-Output '请检查官网和下载链接 https://sshstar.123756.xyz/' }
}
finally {
    Pop-Location
}
