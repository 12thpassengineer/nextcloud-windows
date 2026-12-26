# Makes the files the checks use.
param([Parameter(Mandatory)] [string] $App, [Parameter(Mandatory)] [string] $Out)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force $Out | Out-Null
Add-Type -AssemblyName System.Drawing
$image = [System.Drawing.Bitmap]::new(1600, 1200)
[System.Drawing.Graphics]::FromImage($image).Clear([System.Drawing.Color]::SteelBlue)
$image.Save("$Out\plain.jpg", [System.Drawing.Imaging.ImageFormat]::Jpeg)
$image.Save("$Out\plain.png", [System.Drawing.Imaging.ImageFormat]::Png)

# a photo taken in Paris on this day a year ago, which its details say and its file date does not
$photo = [System.Drawing.Bitmap]::new(1200, 800)
[System.Drawing.Graphics]::FromImage($photo).Clear([System.Drawing.Color]::DarkOrange)
function Add-Detail([int] $Id, [int] $Type, [byte[]] $Value) {
  $detail = [Runtime.CompilerServices.RuntimeHelpers]::GetUninitializedObject([System.Drawing.Imaging.PropertyItem])
  $detail.Id = $Id; $detail.Type = $Type; $detail.Value = $Value; $detail.Len = $Value.Length
  $photo.SetPropertyItem($detail)
}
function Get-Fractions([int[]] $Numbers) { [byte[]] ($Numbers | ForEach-Object { [BitConverter]::GetBytes([uint32] $_) }) }
$taken = [Text.Encoding]::ASCII.GetBytes((Get-Date).AddYears(-1).ToString('yyyy:MM:dd 12:00:00', [Globalization.CultureInfo]::InvariantCulture) + "`0")
Add-Detail 0x9003 2 $taken
Add-Detail 0x9004 2 $taken
Add-Detail 0x0132 2 $taken
Add-Detail 0x0001 2 ([Text.Encoding]::ASCII.GetBytes("N`0"))
Add-Detail 0x0002 5 (Get-Fractions 48, 1, 51, 1, 24, 1)
Add-Detail 0x0003 2 ([Text.Encoding]::ASCII.GetBytes("E`0"))
Add-Detail 0x0004 5 (Get-Fractions 2, 1, 21, 1, 7, 1)
$photo.Save("$Out\last year.jpg", [System.Drawing.Imaging.ImageFormat]::Jpeg)
$PSNativeCommandUseErrorActionPreference = $true
& "$App\ffmpeg\ffmpeg.exe" -loglevel error -y -f lavfi -i 'testsrc=duration=3:size=640x360:rate=25' -pix_fmt yuv420p "$Out\film.mp4"
Invoke-WebRequest 'https://raw.githubusercontent.com/immich-app/test-assets/main/formats/heic/IMG_2682.heic' -OutFile "$Out\iphone.heic" -MaximumRetryCount 6 -RetryIntervalSec 10
Set-Content "$Out\notes.txt" 'Hello from Windows' -NoNewline
Get-ChildItem $Out | ForEach-Object { '{0} {1:n0}' -f $_.Name, $_.Length }
