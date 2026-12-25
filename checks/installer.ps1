# Installs Nextcloud-Server-Setup.exe like a user would, starts the installed app, then uninstalls it and checks nothing is lost.
param(
  [Parameter(Mandatory)] [string] $Setup,
  [Parameter(Mandatory)] [string] $Data # from an earlier run, already set up
)
$ErrorActionPreference = 'Stop'
$app = "$env:LOCALAPPDATA\Programs\Nextcloud Server"
$shortcut = "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Nextcloud Server.lnk"

function Assert-That([bool] $Condition, [string] $Message) { if (-not $Condition) { throw $Message } }
function Wait-Until([string] $What, [int] $Seconds, [scriptblock] $Check) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  while (-not (& $Check)) {
    if ((Get-Date) -gt $deadline) { throw "timed out waiting for $What" }
    Start-Sleep -Milliseconds 500
  }
}
function Test-Nextcloud { try { (Invoke-RestMethod 'http://127.0.0.1:8181/status.php' -TimeoutSec 5).installed -eq $true } catch { $false } }

$watch = [Diagnostics.Stopwatch]::StartNew()
$install = Start-Process $Setup '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART' -Wait -PassThru
Assert-That ($install.ExitCode -eq 0) "the installer ended with $($install.ExitCode)"
Assert-That (Test-Path "$app\NextcloudServer.exe") 'NextcloudServer.exe is missing after installing'
Assert-That (Test-Path $shortcut) 'the Start menu entry is missing'
"ok   installs in {0:n0} seconds, without administrator rights" -f $watch.Elapsed.TotalSeconds

$folder = (Get-Content "$Data\location.json" -Raw | ConvertFrom-Json).folder
$before = (Get-ChildItem $folder -Recurse -File -Exclude *.log).Count
$env:NEXTCLOUD_APP_DATA = $Data
Start-Process "$app\NextcloudServer.exe"
Wait-Until 'the installed app to start Nextcloud' 240 { Test-Nextcloud }
'ok   the installed app starts Nextcloud'
Stop-Process -Name NextcloudServer -Force
Wait-Until 'everything to close' 60 { -not (Get-Process | Where-Object { $_.Path -like "$app\*" }) }

$remove = Start-Process "$app\unins000.exe" '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART' -Wait -PassThru
Assert-That ($remove.ExitCode -eq 0) "the uninstaller ended with $($remove.ExitCode)"
Wait-Until 'the app folder to go' 60 { -not (Test-Path "$app\NextcloudServer.exe") }
Assert-That (-not (Test-Path $shortcut)) 'the Start menu entry is still there'
Assert-That (Test-Path "$folder\system\database\PG_VERSION") 'the database is gone after uninstalling'
Assert-That (Test-Path "$Data\location.json") 'the pointer to the folder is gone after uninstalling'
Assert-That ((Get-ChildItem $folder -Recurse -File -Exclude *.log).Count -ge $before * 0.9) 'files are missing after uninstalling'
$left = if (Test-Path $app) { Get-ChildItem $app -Recurse -File } else { @() }
Assert-That ($left.Count -eq 0) "uninstalling left $($left.Count) files, such as $($left | Select-Object -First 1 -ExpandProperty FullName)"
'ok   uninstalling removes the app and keeps the files and database'
