# 构建和官网打包都按桌面端版本取文件，避免前端重建时清掉安装包。
function Get-WindowsReleaseInfo {
    $root = Split-Path -Parent $PSScriptRoot
    $version = (Get-Content -Raw -LiteralPath "$root/package.json" | ConvertFrom-Json).version
    if ($version -notmatch '^\d+\.\d+\.\d+$') { throw "package.json 的版本号格式不正确，当前值为 $version。" }
    [pscustomobject]@{
        Version = $version
        Directory = Join-Path $root "output/release-v$version"
    }
}

function Get-InstallerSha256([string]$Path) {
    $file = Get-Item -LiteralPath $Path
    $algorithm = [System.Security.Cryptography.SHA256]::Create()
    try {
        $stream = $file.OpenRead()
        try {
            [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
        }
        finally { $stream.Dispose() }
    }
    finally { $algorithm.Dispose() }
}
