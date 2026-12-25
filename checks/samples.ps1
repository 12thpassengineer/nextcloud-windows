# Makes the files the checks use.
param([Parameter(Mandatory)] [string] $App, [Parameter(Mandatory)] [string] $Out)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force $Out | Out-Null
Add-Type -AssemblyName System.Drawing
$image = [System.Drawing.Bitmap]::new(1600, 1200)
[System.Drawing.Graphics]::FromImage($image).Clear([System.Drawing.Color]::SteelBlue)
$image.Save("$Out\plain.jpg", [System.Drawing.Imaging.ImageFormat]::Jpeg)
$image.Save("$Out\plain.png", [System.Drawing.Imaging.ImageFormat]::Png)
$PSNativeCommandUseErrorActionPreference = $true
& "$App\ffmpeg\ffmpeg.exe" -loglevel error -y -f lavfi -i 'testsrc=duration=3:size=640x360:rate=25' -pix_fmt yuv420p "$Out\film.mp4"
Invoke-WebRequest 'https://raw.githubusercontent.com/immich-app/test-assets/main/formats/heic/IMG_2682.heic' -OutFile "$Out\iphone.heic" -MaximumRetryCount 6 -RetryIntervalSec 10
Set-Content "$Out\notes.txt" 'Hello from Windows' -NoNewline
Get-ChildItem $Out | ForEach-Object { '{0} {1:n0}' -f $_.Name, $_.Length }
