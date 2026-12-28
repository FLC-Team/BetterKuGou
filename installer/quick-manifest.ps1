param(
    [Parameter(Mandatory = $true)] [string] $Archive,
    [Parameter(Mandatory = $true)] [string] $Output
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
Add-Type -AssemblyName System.IO.Compression.FileSystem

# Build once per architecture from the exact ZIP included by NSIS. The uninstaller
# is emitted separately by NSIS and must never come from the writable cache.
$archivePath = [IO.Path]::GetFullPath($Archive)
$outputPath = [IO.Path]::GetFullPath($Output)
if ($archivePath -eq $outputPath) { throw 'The manifest and archive must be separate files.' }
$files = [Collections.Generic.List[object]]::new()
$names = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$directories = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$hash = [Security.Cryptography.SHA256]::Create()
$zip = [IO.Compression.ZipFile]::OpenRead($archivePath)
try {
    foreach ($entry in $zip.Entries) {
        $name = $entry.FullName.Replace('/', '\')
        $isDirectory = $name.EndsWith('\')
        if ($isDirectory) { $name = $name.Substring(0, $name.Length - 1) }
        foreach ($segment in $name.Split('\')) {
            if (!$segment -or $segment -match '[<>:"|?*\x00-\x1f]|[ .]$|~[0-9]' -or
                $segment -match '^(CON|PRN|AUX|NUL|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3]|CONIN\$|CONOUT\$)(\.|$)') {
                throw "Unsafe ZIP entry: $name"
            }
        }
        if (($entry.ExternalAttributes -band 0x400) -or (($entry.ExternalAttributes -shr 16) -band 0xf000) -eq 0xa000 -or
            $name -in @('.betterkugou-files.json', 'Uninstall BetterKuGou.exe')) {
            throw "Unsupported ZIP entry: $name"
        }
        $directory = if ($isDirectory) { $name } else { [IO.Path]::GetDirectoryName($name) }
        while ($directory -and $directories.Add($directory)) {
            $directory = [IO.Path]::GetDirectoryName($directory)
        }
        if ($isDirectory) { continue }
        if (!$names.Add($name)) { throw "Duplicate ZIP entry: $name" }
        $stream = $entry.Open()
        try {
            $digest = [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '')
        } finally {
            $stream.Dispose()
        }
        $files.Add(@{ path = $name; length = $entry.Length; sha256 = $digest })
    }
} finally {
    $zip.Dispose()
    $hash.Dispose()
}
if (!$names.Contains('BetterKuGou.exe') -or !$names.Contains('resources\app.asar') -or $names.Overlaps($directories)) {
    throw 'The ZIP does not contain a complete BetterKuGou application.'
}
$record = @{
    product = 'BetterKuGou'; format = 'quick-v1'
    files = $files.ToArray(); directories = [string[]] $directories
}
$bytes = [Text.UTF8Encoding]::new($false, $true).GetBytes(($record | ConvertTo-Json -Compress -Depth 4))
if ($bytes.Length -gt 4194304) { throw 'The update manifest exceeds the installer record size limit.' }
[IO.File]::WriteAllBytes($outputPath, $bytes)
