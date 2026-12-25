# Collects the finished programs this app is made of, checked against known hashes, into one folder.
# Runs on Linux, as nothing in here has to be started. The database and cache are made in their own jobs.
param([Parameter(Mandatory)] [string] $Out)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$ProgressPreference = 'SilentlyContinue'
$versions = Get-Content "$PSScriptRoot/versions.json" -Raw | ConvertFrom-Json -AsHashtable
$downloads = New-Item -ItemType Directory -Force "$Out/../downloads"
New-Item -ItemType Directory -Force $Out | Out-Null

$all = @($versions.programs) + @($versions.apps)
$problems = $all | ForEach-Object -ThrottleLimit 6 -Parallel {
  $ProgressPreference = 'SilentlyContinue'
  $file = Join-Path $using:downloads $_.file
  Invoke-WebRequest $_.url -OutFile $file -MaximumRetryCount 6 -RetryIntervalSec 10
  $hash = (Get-FileHash $file).Hash.ToLower()
  if ($hash -ne $_.sha256) { "$($_.file) has the hash $hash" }
}
if ($problems) { throw "Unexpected files:`n$($problems -join "`n")" }

foreach ($item in $versions.programs) {
  $file = Join-Path $downloads $item.file
  $target = Join-Path $Out $item.to
  New-Item -ItemType Directory -Force $target | Out-Null
  if ($item.file.EndsWith('.zip')) {
    unzip -q -o $file -d $target
  } elseif ($item.file.EndsWith('.tar.bz2')) {
    tar -xjf $file -C $target --strip-components 1
  } else {
    Copy-Item $file $target
  }
}
foreach ($item in $versions.apps) {
  tar -xzf (Join-Path $downloads $item.file) -C "$Out/nextcloud/apps"
}

# Three classes of Nextcloud go through folders and compare the names as Linux writes them. They get a corrected copy,
# which runtime/php/windows.php loads first, so the files of Nextcloud itself stay as they were released.
New-Item -ItemType Directory "$Out/corrected" | Out-Null
foreach ($name in 'lib/private/DB/MigrationService.php', 'lib/private/DB/SchemaChecker.php', 'lib/private/IntegrityCheck/Checker.php') {
  $code = [IO.File]::ReadAllText("$Out/nextcloud/$name")
  $corrected = [regex]::Replace($code, '\\(FilesystemIterator|RecursiveDirectoryIterator)::SKIP_DOTS', '$0 | \FilesystemIterator::UNIX_PATHS')
  if ([regex]::Matches($corrected, 'UNIX_PATHS').Count -ne 1) { throw "$name is not as expected" }
  [IO.File]::WriteAllText("$Out/corrected/$(Split-Path $name -Leaf)", $corrected)
}

# On Windows, PHP says that the folder above "/name" is "\". Nextcloud goes up until it reaches "/", which then never
# comes. So every namespace that asks for the folder above gets a dirname() of its own that answers as on Linux.
$spaces = [Collections.Generic.SortedSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($file in grep -rlE '\bdirname\(' "$Out/nextcloud" --include=*.php) {
  $code = [IO.File]::ReadAllText($file)
  $space = [regex]::Match($code, '(?m)^namespace\s+([\w\\]+)\s*[;{]')
  if ($space.Success -and $code -match '(?<![\\\w>:$])dirname\(' -and $file -notmatch '/(tests?|composer)/') { [void] $spaces.Add($space.Groups[1].Value) }
}
[void] $spaces.Remove('OC\Template') # has one in runtime/php/windows.php
"dirname() for $($spaces.Count) namespaces"
$functions = $spaces | ForEach-Object { "namespace $_ {`n`tfunction dirname(string `$path, int `$levels = 1): string {`n`t`t`$parent = \dirname(`$path, `$levels);`n`t`treturn `$parent === '\\' ? '/' : `$parent;`n`t}`n}`n" }
[IO.File]::WriteAllText("$Out/corrected/dirname.php", "<?php`n`n// Made by build/base.ps1.`n`n$($functions -join "`n")")
php -l "$Out/corrected/dirname.php"
'Places that this does not reach:'
grep -rnE '\\dirname\(|use function dirname|PATHINFO_DIRNAME' "$Out/nextcloud/lib" "$Out/nextcloud/core" "$Out/nextcloud/apps" --include=*.php | grep -vE '/(vendor|composer|tests)/|__DIR__|__FILE__' | cut -c1-260 | sed "s|$Out/||" | head -40

# PHP: the extensions go beside the others, and the libraries they need beside PHP itself
foreach ($name in 'redis', 'imagick') {
  Get-ChildItem "$Out/$name" -Filter "php_$name.dll" | Move-Item -Destination "$Out/php/ext"
  Get-ChildItem "$Out/$name" -Filter *.dll | Move-Item -Destination "$Out/php"
  Remove-Item "$Out/$name" -Recurse
}
Remove-Item "$Out/php/dev", "$Out/php/extras/ssl", "$Out/php/phpdbg.exe", "$Out/php/php8embed.lib" -Recurse -ErrorAction SilentlyContinue

# Windows can't unpack links without administrator rights, so each becomes a copy of the file it names
$root = (Resolve-Path $Out).Path
foreach ($link in find $root -type l) {
  $real = readlink --canonicalize-existing $link
  if (-not $real.StartsWith("$root/") -or -not (Test-Path $real -PathType Leaf)) { throw "$link leads to $real" }
  cp --remove-destination $real $link
}

$bundle = [ordered]@{
  nextcloud = $versions.nextcloud
  release = "$($versions.nextcloud)-$((Get-FileHash "$PSScriptRoot/versions.json").Hash.Substring(0, 8).ToLower())"
  enabledApps = @($versions.apps.id) + @('files_external', 'thispc')
  disabledApps = @($versions.disabledApps)
}
$bundle | ConvertTo-Json | Set-Content "$Out/bundle.json"
Get-ChildItem $Out -Directory | ForEach-Object { '{0,-10} {1,6:n0} MB' -f $_.Name, ((Get-ChildItem $_ -Recurse -File | Measure-Object Length -Sum).Sum / 1MB) }
