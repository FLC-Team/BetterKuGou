param(
    [Parameter(Mandatory = $true, Position = 0)]
    [ValidateSet('validate', 'prepare', 'quickempty', 'quickverify', 'quickcopy', 'commit', 'finish', 'rollback', 'uninstall')]
    [string] $Action
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')

$manifestName = '.betterkugou-files.json'
$transactionName = 'transaction.json'
$committedName = 'committed.json'
$maxRecordBytes = 4194304
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$utf16 = [Text.UnicodeEncoding]::new($false, $false)
$machine = $env:BK_INSTALL_MODE -eq 'all'
$registered = $env:BK_INSTALL_EXISTING -eq '1'

function Assert-PathSegment([string] $Segment) {
    if (!$Segment -or $Segment -match '[<>:"/\\|?*\x00-\x1f]|[ .]$|~[0-9]' -or
        $Segment -match '^(CON|PRN|AUX|NUL|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3]|CONIN\$|CONOUT\$)(\.|$)') {
        throw "无效的文件或文件夹名称。$Segment"
    }
}

function Get-AbsolutePath([string] $Path) {
    if ($Path -notmatch '^[a-z]:\\[^\\]') {
        throw '请选择本地 Windows 驱动器上的完整路径。'
    }
    $Path = $Path.TrimEnd('\')
    foreach ($segment in $Path.Substring(3).Split('\')) {
        Assert-PathSegment $segment
    }
    return [IO.Path]::GetFullPath($Path)
}

function Get-Attributes([string] $Path) {
    try {
        return [IO.File]::GetAttributes($Path)
    } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] {
        return $null
    }
}

function Assert-DirectoryPath([string] $Path) {
    # Inspect ancestors from the drive down before resolving any child.
    $root = [IO.Path]::GetPathRoot($Path)
    $current = $root
    foreach ($segment in $Path.Substring($root.Length).Split('\')) {
        if (!$segment) { continue }
        $current = [IO.Path]::Combine($current, $segment)
        $attributes = Get-Attributes $current
        if ($null -eq $attributes) { return }
        if (($attributes -band [IO.FileAttributes]::ReparsePoint) -or
            !($attributes -band [IO.FileAttributes]::Directory)) {
            throw "安装路径包含链接或非文件夹项目。$current"
        }
    }
}

# Reject unsafe path types and shared system directories before examining the destination's contents.
function Assert-TargetLocation {
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($target))
    if ($drive.DriveType -notin @('Fixed', 'Removable')) {
        throw '安装位置必须在本地固定或可移动驱动器上。'
    }
    Assert-DirectoryPath $target

    $programRoots = @(
        $env:ProgramFiles, $env:ProgramW6432, [Environment]::GetEnvironmentVariable('ProgramFiles(x86)'),
        $env:BK_INSTALL_MACHINE_ROOT, $env:BK_INSTALL_MACHINE_ROOT_X86
    )
    if ($machine) {
        $sharedRoots = $programRoots + @(
            $env:windir, $env:ProgramData, $env:CommonProgramW6432,
            [Environment]::GetFolderPath('CommonProgramFiles'), [Environment]::GetFolderPath('CommonProgramFilesX86')
        )
        if ($target -in $sharedRoots -or ($env:windir -and
                $target.StartsWith($env:windir.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase))) {
            throw '请选择专用安装文件夹。Windows 系统目录和共用目录不能作为安装位置。'
        }
        return
    }

    $systemRoots = $programRoots + @($env:windir, $env:ProgramData)
    foreach ($root in $systemRoots) {
        if ($root -and ($target -eq $root -or
                $target.StartsWith($root.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase))) {
            throw '请在 Windows 和 Program Files 目录之外选择专用安装位置。'
        }
    }
    $personalRoots = @(
        $env:USERPROFILE, $env:PUBLIC, $env:APPDATA, $env:LOCALAPPDATA,
        [Environment]::GetFolderPath('DesktopDirectory'), [Environment]::GetFolderPath('MyDocuments'),
        [Environment]::GetFolderPath('MyMusic'), [Environment]::GetFolderPath('MyPictures'),
        [Environment]::GetFolderPath('MyVideos')
    )
    if ($env:USERPROFILE) {
        $personalRoots += [IO.Path]::GetDirectoryName($env:USERPROFILE)
        $personalRoots += [IO.Path]::Combine($env:USERPROFILE, 'Downloads')
    }
    if ($target -in $personalRoots -or
        ($env:USERPROFILE -and $parent -eq [IO.Path]::GetDirectoryName($env:USERPROFILE))) {
        throw '请在此文件夹内选择一个专用的安装子目录。'
    }
}

function Test-OrdinaryFile([string] $Path) {
    $attributes = Get-Attributes $Path
    if ($null -eq $attributes) { return $false }
    if ($attributes -band ([IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReparsePoint)) {
        throw "预期位置必须是普通文件。$Path"
    }
    return $true
}

function Read-Record([string] $Path) {
    if (!(Test-OrdinaryFile $Path) -or [IO.FileInfo]::new($Path).Length -gt $maxRecordBytes) {
        throw "安装记录缺失或无效。$Path"
    }
    return [IO.File]::ReadAllText($Path, $utf8) | ConvertFrom-Json
}

function Write-Record([string] $Path, $Record) {
    $bytes = $utf8.GetBytes(($Record | ConvertTo-Json -Compress -Depth 4))
    if ($bytes.Length -gt $maxRecordBytes) { throw '安装文件清单超过大小限制。' }
    $stream = [IO.File]::Open($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
    try {
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Flush($true)
    } finally {
        $stream.Dispose()
    }
}

function Assert-RecordId([string] $Id) {
    if ($Id -notmatch '^[a-f0-9]{32}$') { throw '安装记录标识无效。' }
}

function Get-Transaction {
    if ($null -eq (Get-Attributes $workspace)) { return $null }
    Assert-DirectoryPath $workspace
    $record = Read-Record ([IO.Path]::Combine($workspace, $transactionName))
    if ($record.product -ne 'BetterKuGou' -or $record.target -ne $target) {
        throw "无法识别安装工作目录，其中的文件已保留。$workspace"
    }
    Assert-RecordId $record.id
    Assert-Version $record.version
    foreach ($entry in [IO.Directory]::GetFileSystemEntries($workspace)) {
        if ([IO.Path]::GetFileName($entry) -notin @($transactionName, $committedName)) {
            throw "安装工作目录含有未知文件，其中的文件已保留。$workspace"
        }
    }
    $newPath = "$target.BetterKuGou-new-$($record.id)"
    $oldPath = "$target.BetterKuGou-old-$($record.id)"
    Assert-DirectoryPath $newPath
    Assert-DirectoryPath $oldPath
    $marker = [IO.Path]::Combine($workspace, $committedName)
    $committed = $false
    if (Test-OrdinaryFile $marker) {
        try {
            $committed = (Read-Record $marker).id -eq $record.id
        } catch {
            # An interrupted marker write has not authorized deleting the old tree.
            $null = $_
        }
    }
    return @{
        id = $record.id; version = $record.version; originalVersion = $record.originalVersion
        committed = $committed; stage = $newPath; previous = $oldPath
    }
}

function Get-Inventory([string] $Root) {
    Assert-DirectoryPath $Root
    $files = [Collections.Generic.List[string]]::new()
    $directories = [Collections.Generic.List[string]]::new()
    $pending = [Collections.Generic.Stack[string]]::new()
    $pending.Push($Root)
    while ($pending.Count) {
        $directory = $pending.Pop()
        foreach ($entry in [IO.Directory]::GetFileSystemEntries($directory)) {
            $relative = $entry.Substring($Root.Length + 1)
            Assert-PathSegment ([IO.Path]::GetFileName($entry))
            $attributes = [IO.File]::GetAttributes($entry)
            if ($attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw "安装文件中包含链接。$entry"
            }
            if ($attributes -band [IO.FileAttributes]::Directory) {
                $directories.Add($relative)
                $pending.Push($entry)
            } elseif ($relative -ne $manifestName) {
                $files.Add($relative)
            }
        }
    }
    return @{ files = $files.ToArray(); directories = $directories.ToArray() }
}

# Only the application creates the temporary cache. Never use it as a destination
# for elevated writes or let it overlap the live installation or the transaction.
function Get-QuickPayload {
    $payload = Get-AbsolutePath $env:BK_QUICK_PAYLOAD
    if (!$registered -or $payload -notmatch '\\bk-quick-[0-9a-f]{32}\\payload$' -or
        [IO.DriveInfo]::new([IO.Path]::GetPathRoot($payload)).DriveType -notin @('Fixed', 'Removable')) {
        throw '快速更新缓存位置无效。'
    }
    foreach ($root in @($target, $workspace, $stage, $previous)) {
        if ($root -and (($payload + '\').StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase) -or
            ($root + '\').StartsWith($payload + '\', [StringComparison]::OrdinalIgnoreCase))) {
            throw '快速更新缓存不能位于安装目录或工作目录内。'
        }
    }
    Assert-DirectoryPath $payload
    if (![IO.Directory]::Exists($payload)) { throw '找不到快速更新缓存。' }
    return $payload
}

# The manifest is extracted from the installer into its private plugin directory.
# Match the full file and directory sets before letting any cached bytes into the stage.
function Get-QuickManifest {
    $path = Get-AbsolutePath $env:BK_QUICK_MANIFEST
    Assert-DirectoryPath ([IO.Path]::GetDirectoryName($path))
    $record = Read-Record $path
    if ($record.product -ne 'BetterKuGou' -or $record.format -ne 'quick-v1' -or
        $record.files -isnot [array] -or $record.directories -isnot [array]) {
        throw '快速更新文件清单无效。'
    }
    $files = [Collections.Generic.Dictionary[string, object]]::new([StringComparer]::OrdinalIgnoreCase)
    $directories = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($relative in $record.directories) {
        if ($relative -isnot [string] -or !$directories.Add($relative)) { throw '快速更新目录清单无效。' }
    }
    foreach ($item in $record.files) {
        if ($item.path -isnot [string] -or $item.path -in @($manifestName, $uninstallerExe) -or
            $item.sha256 -isnot [string] -or $item.sha256 -notmatch '\A[0-9a-f]{64}\z' -or
            ($item.length -isnot [long] -and $item.length -isnot [int]) -or $item.length -lt 0) {
            throw '快速更新文件条目无效。'
        }
        $files.Add($item.path, $item)
    }
    foreach ($required in @($appExe, 'resources\app.asar')) {
        if (!$files.ContainsKey($required) -or !$files[$required].length) { throw "快速更新清单缺少有效文件。$required" }
    }
    return @{ files = $files; directories = $directories }
}

# Enumerated, validated relative paths are the only paths used for I/O. Reading
# through streams avoids propagating NTFS alternate streams or source permissions.
function Test-QuickFiles([string] $Root, $Inventory, $Expected, [bool] $Copy, [bool] $WithUninstaller) {
    if ($null -ne (Get-Attributes ([IO.Path]::Combine($Root, $manifestName))) -or
        !$Expected.directories.SetEquals($Inventory.directories) -or
        $Inventory.files.Length -ne ($Expected.files.Count + [int] $WithUninstaller)) {
        throw '快速更新文件列表与安装包不一致。'
    }
    foreach ($relative in $Inventory.files) {
        if ($WithUninstaller -and $relative -eq $uninstallerExe) { continue }
        if (!$Expected.files.ContainsKey($relative)) { throw "快速更新包含未知文件。$relative" }
    }
    if ($Copy) {
        foreach ($relative in $Inventory.directories) {
            $directory = [IO.Path]::Combine($stage, $relative)
            Assert-DirectoryPath $directory
            [void][IO.Directory]::CreateDirectory($directory)
        }
    }
    $hash = [Security.Cryptography.SHA256]::Create()
    try {
        foreach ($relative in $Inventory.files) {
            if ($WithUninstaller -and $relative -eq $uninstallerExe) { continue }
            $item = $Expected.files[$relative]
            $source = [IO.Path]::Combine($Root, $relative)
            if (!(Test-OrdinaryFile $source)) { throw "快速更新文件不存在。$relative" }
            $inputStream = [IO.File]::OpenRead($source)
            try {
                if ($inputStream.Length -ne $item.length) { throw "快速更新文件大小不符。$relative" }
                if ($Copy) {
                    $destination = [IO.Path]::Combine($stage, $relative)
                    Assert-DirectoryPath ([IO.Path]::GetDirectoryName($destination))
                    $outputStream = [IO.File]::Open($destination, [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
                    try {
                        $inputStream.CopyTo($outputStream)
                        $outputStream.Position = 0
                        $digest = $hash.ComputeHash($outputStream)
                    } finally {
                        $outputStream.Dispose()
                    }
                } else {
                    $digest = $hash.ComputeHash($inputStream)
                }
                if ([BitConverter]::ToString($digest).Replace('-', '') -ne $item.sha256) {
                    throw "快速更新文件 SHA256 校验失败。$relative"
                }
            } finally {
                $inputStream.Dispose()
            }
        }
    } finally {
        $hash.Dispose()
    }
}

function Get-Manifest([string] $Root) {
    Assert-DirectoryPath $Root
    $record = Read-Record ([IO.Path]::Combine($Root, $manifestName))
    if ($record.product -ne 'BetterKuGou' -or $record.format -ne 1 -or
        $record.files -isnot [array] -or $record.directories -isnot [array]) {
        throw "安装文件清单无效。$Root"
    }
    Assert-RecordId $record.id
    $directories = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $files = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($list in @(@{ values = $record.directories; seen = $directories }, @{ values = $record.files; seen = $files })) {
        foreach ($relative in $list.values) {
            if ($relative -isnot [string] -or $relative -eq $manifestName) {
                throw "安装文件清单中有无效条目。$Root"
            }
            foreach ($segment in $relative.Split('\')) { Assert-PathSegment $segment }
            if (!$list.seen.Add($relative)) { throw "安装文件清单中有重复条目。$relative" }
        }
    }
    foreach ($relative in @($record.files) + @($record.directories)) {
        $directory = [IO.Path]::GetDirectoryName($relative)
        if ($directory -and !$directories.Contains($directory)) {
            throw "安装文件清单缺少此条目的父目录。$relative"
        }
    }
    if (!$files.Contains($appExe) -or !$files.Contains($uninstallerExe) -or
        !$files.Contains('resources\app.asar') -or $directories.Overlaps($files)) {
        throw "安装文件清单不完整。$Root"
    }
    return @{ id = $record.id; files = $files; directories = $directories }
}

function Test-Published($Transaction) {
    $path = [IO.Path]::Combine($target, $manifestName)
    if ($null -eq (Get-Attributes $path)) { return $false }
    try {
        return (Get-Manifest $target).id -eq $Transaction.id
    } catch {
        return $false
    }
}

function Assert-InstallDestination($Transaction) {
    if (![IO.Directory]::Exists($target) -or [IO.Directory]::GetFileSystemEntries($target).Length -eq 0) { return }
    if ($null -ne $Transaction -and (Test-Published $Transaction)) { return }
    if (!$registered) {
        throw '目标文件夹已有文件。请选择新建文件夹或空文件夹。'
    }
    $manifest = [IO.Path]::Combine($target, $manifestName)
    if ($null -ne (Get-Attributes $manifest)) {
        try {
            $null = Get-Manifest $target
            return
        } catch {
            # If a legacy copy can be identified, preserve the whole directory.
            $null = $_
        }
    }
    Assert-DirectoryPath ([IO.Path]::Combine($target, 'resources'))
    if (!(Test-OrdinaryFile ([IO.Path]::Combine($target, $appExe))) -or
        !(Test-OrdinaryFile ([IO.Path]::Combine($target, 'resources\app.asar')))) {
        throw '已登记的安装目录含有文件，且无法确认其中的 BetterKuGou 安装。'
    }
}

function Test-BackupRequired([string] $Root) {
    if (![IO.Directory]::Exists($Root) -or [IO.Directory]::GetFileSystemEntries($Root).Length -eq 0) { return $false }
    try {
        $manifest = Get-Manifest $Root
        $actual = Get-Inventory $Root
        return !$manifest.files.SetEquals($actual.files) -or !$manifest.directories.SetEquals($actual.directories)
    } catch {
        return $true
    }
}

function Assert-BackupConsent([string] $Root) {
    if ($env:BK_INSTALL_ALLOW_BACKUP -ne '1' -and (Test-BackupRequired $Root)) {
        throw '原安装目录含有需要备份的文件。请返回并确认备份后再继续。'
    }
}

function Assert-Version([string] $Version) {
    if ($Version -notmatch '^\d+\.\d+\.\d+[-+a-z0-9.]*$' -or $Version.Length -gt 128) {
        throw '安装包版本无效。'
    }
}

function Remove-Inventory([string] $Root, $Inventory, [bool] $HasManifest) {
    # Validate the full set before deleting anything, and delete exact paths only.
    foreach ($relative in $Inventory.directories) {
        $directory = [IO.Path]::Combine($Root, $relative)
        Assert-DirectoryPath $directory
    }
    foreach ($relative in $Inventory.files) {
        $path = [IO.Path]::Combine($Root, $relative)
        if (Test-OrdinaryFile $path) {
            # Fail before removing anything when a program still owns an installed file.
            [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None).Dispose()
        }
    }
    foreach ($relative in $Inventory.files) {
        if ($relative -eq $uninstallerExe) { continue }
        $path = [IO.Path]::Combine($Root, $relative)
        Assert-DirectoryPath ([IO.Path]::GetDirectoryName($path))
        if (Test-OrdinaryFile $path) { [IO.File]::Delete($path) }
    }
    $uninstaller = [IO.Path]::Combine($Root, $uninstallerExe)
    if ($uninstallerExe -in $Inventory.files -and (Test-OrdinaryFile $uninstaller)) { [IO.File]::Delete($uninstaller) }
    foreach ($relative in @($Inventory.directories | Sort-Object Length -Descending)) {
        Remove-EmptyDirectory ([IO.Path]::Combine($Root, $relative))
    }
    if ($HasManifest) { [IO.File]::Delete([IO.Path]::Combine($Root, $manifestName)) }
    Remove-EmptyDirectory $Root
}

function Remove-EmptyDirectory([string] $Path) {
    Assert-DirectoryPath $Path
    if ([IO.Directory]::Exists($Path) -and [IO.Directory]::GetFileSystemEntries($Path).Length -eq 0) {
        [IO.Directory]::Delete($Path)
    }
}

function Save-RecoveryDirectory([string] $Path, [string] $Label) {
    $suffix = [Guid]::NewGuid().ToString('N').Substring(0, 8)
    $saved = "$target.BetterKuGou-$Label-$suffix"
    Move-Directory $Path $saved
    return $saved
}

function Move-Directory([string] $Source, [string] $Destination) {
    # Antivirus scanners can briefly hold a newly extracted file without delete sharing.
    # A failed rename is retried only while both sides retain their original state.
    for ($attempt = 0; $attempt -lt 6; $attempt++) {
        Assert-DirectoryPath $Source
        Assert-DirectoryPath ([IO.Path]::GetDirectoryName($Destination))
        try {
            [IO.Directory]::Move($Source, $Destination)
            return
        } catch [IO.IOException], [UnauthorizedAccessException] {
            if ($attempt -eq 5 -or ![IO.Directory]::Exists($Source) -or $null -ne (Get-Attributes $Destination)) { throw }
            Start-Sleep -Milliseconds 200
        }
    }
}

function Remove-Workspace {
    if ([IO.Directory]::Exists($stage) -or [IO.Directory]::Exists($previous)) {
        throw "安装恢复文件已保留。$workspace"
    }
    [IO.File]::Delete([IO.Path]::Combine($workspace, $committedName))
    [IO.File]::Delete([IO.Path]::Combine($workspace, $transactionName))
    [IO.Directory]::Delete($workspace)
}

function Remove-Stage {
    if (![IO.Directory]::Exists($stage)) { return }
    try {
        $inventory = Get-Inventory $stage
        Remove-Inventory $stage $inventory $true
        if (![IO.Directory]::Exists($stage)) { return }
    } catch {
        # A changed or locked stage is retained so cleanup cannot discard unknown files.
        $null = $_
    }
    return Save-RecoveryDirectory $stage 'incomplete'
}

function Undo-Transaction($Transaction) {
    if ($Transaction.committed) { throw "已登记的安装需要完成清理。$workspace" }
    if (Test-Published $Transaction) {
        if ([IO.Directory]::Exists($stage)) { throw "无法确定上次安装的状态，已保留恢复文件。$workspace" }
        Move-Directory $target $stage
    }
    if ([IO.Directory]::Exists($previous)) {
        if ([IO.Directory]::Exists($target)) { throw "原安装文件已保留。$previous" }
        Move-Directory $previous $target
    }
    $retained = Remove-Stage
    Remove-Workspace
    return $retained
}

function Complete-Transaction($Transaction) {
    if (!(Test-Published $Transaction) -or [IO.Directory]::Exists($stage)) {
        throw "新版安装文件尚未发布。$workspace"
    }
    if (!$Transaction.committed) {
        # Registry registration is complete. Retain that fact before changing the backup.
        $marker = [IO.Path]::Combine($workspace, $committedName)
        [IO.File]::Delete($marker)
        Write-Record $marker @{ id = $Transaction.id }
    }
    $retained = $null
    if ([IO.Directory]::Exists($previous)) {
        Remove-EmptyDirectory $previous
        if ([IO.Directory]::Exists($previous)) {
            try {
                if (!(Test-BackupRequired $previous)) {
                    Remove-Inventory $previous (Get-Manifest $previous) $true
                }
            } catch {
                # Legacy, modified or inaccessible trees must remain recoverable.
                $null = $_
            }
            if ([IO.Directory]::Exists($previous)) {
                $retained = Save-RecoveryDirectory $previous 'backup'
            }
        }
    }
    Remove-Workspace
    return $retained
}

function Write-Result([string] $Value) {
    if ($env:BK_INSTALL_RESULT) {
        [IO.File]::WriteAllText($env:BK_INSTALL_RESULT, $Value, $utf16)
    } elseif ($Value) {
        [Console]::WriteLine($Value)
    }
}

try {
    if ($env:BK_INSTALL_MODE -notin @('CurrentUser', 'all') -or
        $env:BK_INSTALL_EXISTING -notin @('0', '1')) { throw '安装范围无效。' }
    $appExe = $env:BK_INSTALL_EXE
    $uninstallerExe = $env:BK_INSTALL_UNINSTALLER
    $packageVersion = $env:BK_INSTALL_VERSION
    Assert-Version $packageVersion
    Assert-PathSegment $appExe
    Assert-PathSegment $uninstallerExe
    if ($appExe -notlike '*.exe' -or $uninstallerExe -notlike '*.exe' -or $appExe -eq $uninstallerExe) {
        throw '应用程序或卸载程序的文件名无效。'
    }
    $target = Get-AbsolutePath $env:BK_INSTALL_TARGET
    $parent = [IO.Path]::GetDirectoryName($target)
    $workspace = "$target.BetterKuGou-install"
    Assert-TargetLocation
    $transaction = Get-Transaction
    $stage = if ($null -ne $transaction) { $transaction.stage }
    $previous = if ($null -ne $transaction) { $transaction.previous }
    $result = $null

    switch ($Action) {
        'quickempty' {
            $payload = Get-QuickPayload
            if ([IO.Directory]::GetFileSystemEntries($payload).Length) { throw '快速更新缓存文件夹必须为空。' }
        }
        'quickverify' {
            $payload = Get-QuickPayload
            Test-QuickFiles $payload (Get-Inventory $payload) (Get-QuickManifest) $false $false
        }
        'quickcopy' {
            $payload = Get-QuickPayload
            if ($null -eq $transaction -or $packageVersion -ne $transaction.version -or $transaction.committed -or
                ![IO.Directory]::Exists($stage) -or [IO.Directory]::Exists($previous) -or
                [IO.Directory]::GetFileSystemEntries($stage).Length) {
                throw '快速更新需要本次安装的空暂存目录。'
            }
            Test-QuickFiles $payload (Get-Inventory $payload) (Get-QuickManifest) $true $false
        }
        'validate' {
            Assert-InstallDestination $transaction
            $oldRoot = if ([IO.Directory]::Exists($previous)) { $previous } else { $target }
            $result = if (Test-BackupRequired $oldRoot) { "backup|$target" } else { $target }
        }
        'prepare' {
            if ($null -ne $transaction) {
                # Keep an already published, registered copy available after a power loss.
                $versionRegistered = $registered -and $env:BK_INSTALL_RECORDED_VERSION -eq $transaction.version -and
                    $transaction.originalVersion -ne $transaction.version
                if (($transaction.committed -or $versionRegistered) -and (Test-Published $transaction)) {
                    $retained = Complete-Transaction $transaction
                } else {
                    $retained = Undo-Transaction $transaction
                }
                if ($retained) { throw "上次安装的文件已保留在 $retained 。请重新运行安装包。" }
            }
            Assert-InstallDestination $null
            Assert-BackupConsent $target
            [void][IO.Directory]::CreateDirectory($parent)
            Assert-DirectoryPath $parent
            if ($null -ne (Get-Attributes $workspace)) { throw "安装工作目录已存在。$workspace" }
            [void][IO.Directory]::CreateDirectory($workspace)
            $transaction = @{
                product = 'BetterKuGou'; target = $target; id = [Guid]::NewGuid().ToString('N')
                version = $packageVersion; originalVersion = [string] $env:BK_INSTALL_RECORDED_VERSION
            }
            Write-Record ([IO.Path]::Combine($workspace, $transactionName)) $transaction
            $stage = "$target.BetterKuGou-new-$($transaction.id)"
            if ($null -ne (Get-Attributes $stage)) { throw "安装暂存目录已存在。$stage" }
            [void][IO.Directory]::CreateDirectory($stage)
            $result = $stage
        }
        'commit' {
            if ($null -eq $transaction -or $packageVersion -ne $transaction.version -or
                ![IO.Directory]::Exists($stage) -or [IO.Directory]::Exists($previous)) {
                throw '新版文件的暂存目录不可用。'
            }
            Assert-InstallDestination $transaction
            $inventory = Get-Inventory $stage
            if ($env:BK_QUICK_MANIFEST) {
                # The original process can take time to save and quit after the copy.
                # Recheck the exact tree before switching, excluding only NSIS's own uninstaller.
                Test-QuickFiles $stage $inventory (Get-QuickManifest) $false $true
            }
            foreach ($relative in @($appExe, $uninstallerExe, 'resources\app.asar')) {
                if ($relative -notin $inventory.files -or [IO.FileInfo]::new([IO.Path]::Combine($stage, $relative)).Length -le 0) {
                    throw "安装包缺少有效文件。$relative"
                }
            }
            Write-Record ([IO.Path]::Combine($stage, $manifestName)) @{
                product = 'BetterKuGou'; format = 1; id = $transaction.id
                files = $inventory.files; directories = $inventory.directories
            }
            try {
                if ([IO.Directory]::Exists($target)) {
                    Assert-BackupConsent $target
                    Move-Directory $target $previous
                    Assert-BackupConsent $previous
                }
                Move-Directory $stage $target
            } catch {
                if ([IO.Directory]::Exists($previous) -and ![IO.Directory]::Exists($target)) {
                    Move-Directory $previous $target
                }
                throw
            }
        }
        'finish' {
            if ($null -eq $transaction) { throw '找不到本次安装的操作记录。' }
            $result = Complete-Transaction $transaction
        }
        'rollback' {
            if ($null -ne $transaction) { $result = Undo-Transaction $transaction }
        }
        'uninstall' {
            if ($null -ne $transaction) { throw "请先重新运行安装包，恢复上次安装。$workspace" }
            $manifest = Get-Manifest $target
            Remove-Inventory $target $manifest $true
        }
    }
    Write-Result $result
    exit 0
} catch {
    if ($env:BK_INSTALL_RESULT) {
        Write-Result ($_.Exception.Message -replace '[\r\n]+', ' ')
    } else {
        [Console]::Error.WriteLine($_.Exception.Message)
    }
    exit 1
}
