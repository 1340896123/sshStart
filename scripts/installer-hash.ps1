# Use the same streaming SHA-256 implementation in Windows PowerShell and PowerShell 7.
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
