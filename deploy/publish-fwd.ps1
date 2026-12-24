$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$remoteDirectory = $null

function Assert-Command([string]$Step) {
    if ($LASTEXITCODE -ne 0) { throw "$Step，退出码 $LASTEXITCODE。" }
}

Push-Location $projectRoot
try {
    npm.cmd run sync-server:test
    Assert-Command '云同步服务测试失败'

    $remoteDirectory = ssh -o BatchMode=yes -o ConnectTimeout=10 fwd 'mktemp -d /tmp/sshstar-sync.XXXXXXXX'
    Assert-Command '无法在 fwd 上创建临时发布目录'
    if ($remoteDirectory -isnot [string] -or $remoteDirectory -cnotmatch '^/tmp/sshstar-sync\.[A-Za-z0-9]{8}$') {
        throw 'fwd 返回的临时目录路径无效。'
    }

    scp -o BatchMode=yes -o ConnectTimeout=10 server/src/app.mjs server/src/index.mjs deploy/install-sync-fwd.py "fwd:$remoteDirectory/"
    Assert-Command '上传云同步服务文件失败'

    ssh -o BatchMode=yes -o ConnectTimeout=10 fwd "python3 '$remoteDirectory/install-sync-fwd.py'"
    Assert-Command 'fwd 云同步服务部署失败'

    $healthUrl = 'https://sshdw.123756.xyz/healthz'
    $health = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 15
    if ($health.status -ne 'ok') { throw "线上服务已重启，但 $healthUrl 没有返回正常状态。" }
    Write-Output "fwd 云同步服务已通过线上检查 $healthUrl"
}
finally {
    if ($remoteDirectory -is [string] -and $remoteDirectory -cmatch '^/tmp/sshstar-sync\.[A-Za-z0-9]{8}$') {
        ssh -o BatchMode=yes -o ConnectTimeout=10 fwd "rm -f -- '$remoteDirectory/app.mjs' '$remoteDirectory/index.mjs' '$remoteDirectory/install-sync-fwd.py' && rmdir -- '$remoteDirectory'"
        if ($LASTEXITCODE -ne 0) { Write-Warning "无法清理 fwd 临时发布目录 $remoteDirectory。" }
    }
    Pop-Location
}

& "$PSScriptRoot/deploy-website.ps1" -ReuseLiveDownloads
