# The vault program's own icon beside the clock can be removed.
param([Parameter(Mandatory)] [string] $App)
$ErrorActionPreference = 'Stop'
$code = (Get-Content "$PSScriptRoot\..\host\TrayIcons.cs" -Raw) -replace 'internal static class', 'public static class'
Add-Type -TypeDefinition $code -IgnoreWarnings
$program = Start-Process "$App\vault\cppcryptfs.exe" '--tray' -PassThru
try {
  Start-Sleep 8
  $removed = [NextcloudForWindows.TrayIcons]::Hide([int[]] @($program.Id))
  if ($removed -ne 1) { throw "FAILED: removed $removed icons" }
  if ([NextcloudForWindows.TrayIcons]::Hide([int[]] @($program.Id)) -ne 0) { throw 'FAILED: the icon is still there' }
  'ok   the icon of the vault program is removed'
} finally {
  Stop-Process $program -Force
}
