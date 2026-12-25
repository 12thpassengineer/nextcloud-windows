# Puts the finished parts together into one folder that runs without installing anything else.
param(
  [Parameter(Mandatory)] [string] $Parts, # base.tar, postgres.tar, valkey.tar and window.tar
  [Parameter(Mandatory)] [string] $App
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$repository = Split-Path $PSScriptRoot

New-Item -ItemType Directory $App, "$App\licenses" | Out-Null
foreach ($part in 'base', 'postgres', 'valkey', 'window') { tar -xf "$Parts\$part.tar" -C $App }

# what Microsoft's compiler needs at run time, so nothing has to be installed
$runtime = Get-ChildItem "$App\postgres\bin\vcruntime140*.dll", "$App\postgres\bin\msvcp140.dll"
Copy-Item $runtime "$App\node"
Copy-Item $runtime "$App\php"

Copy-Item "$repository\ui", "$repository\runtime" $App -Recurse
Copy-Item "$repository\app\thispc" "$App\nextcloud\apps\thispc" -Recurse
Copy-Item "$App\nextcloud\core\img\favicon.svg" "$App\ui\logo.svg"
Copy-Item "$repository\LICENSE" "$App\licenses\Nextcloud Server for Windows.txt"
Copy-Item "$repository\THIRD-PARTY.md" "$App\licenses"

$files = Get-ChildItem $App -Recurse -File
$longest = $files | Sort-Object { $_.FullName.Length } | Select-Object -Last 1
"{0:n0} files, {1:n0} MB, longest path {2} characters: {3}" -f $files.Count, (($files | Measure-Object Length -Sum).Sum / 1MB), ($longest.FullName.Length - $App.Length - 1), $longest.FullName.Substring($App.Length + 1)
