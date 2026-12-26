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

# Only what is tested here is in the package. An app that is not there can't break anything.
$kept = @($versions.keptApps) + @($versions.apps.id)
foreach ($name in $kept) { if (-not (Test-Path "$Out/nextcloud/apps/$name/appinfo/info.xml")) { throw "$name is missing" } }
Get-ChildItem "$Out/nextcloud/apps" -Directory | Where-Object Name -NotIn $kept | Remove-Item -Recurse -Force
"$($kept.Count) apps are left"

# A few classes of Nextcloud only expect file names as Linux writes them. They get a corrected copy, which the class
# loader takes instead, so the files of Nextcloud itself stay as they were released. Each correction has to fit exactly.
New-Item -ItemType Directory "$Out/corrected" | Out-Null
$unixPaths = @{ from = '\\(FilesystemIterator|RecursiveDirectoryIterator)::SKIP_DOTS'; to = '$0 | \FilesystemIterator::UNIX_PATHS' }
$corrections = @(
  @{ class = 'OC\DB\MigrationService'; file = 'lib/private/DB/MigrationService.php' } + $unixPaths
  @{ class = 'OC\DB\SchemaChecker'; file = 'lib/private/DB/SchemaChecker.php' } + $unixPaths
  @{ class = 'OC\IntegrityCheck\Checker'; file = 'lib/private/IntegrityCheck/Checker.php' } + $unixPaths
  # goes up through folders with dirname(), see below
  @{ class = 'OC\Files\SetupManager'; file = 'lib/private/Files/SetupManager.php'; from = '(?m)^use function dirname;\n'; to = '' }
  @{ class = 'OCA\Files_External\Controller\ApiController'; file = 'apps/files_external/lib/Controller/ApiController.php'; from = '\\dirname\('; to = 'dirname(' }
  # puts "/" before the full path of a temporary file, which starts with a drive here
  @{ class = 'OCA\Photos\Service\ReverseGeoCoderService'; file = 'apps/photos/lib/Service/ReverseGeoCoderService.php'; from = 'new FSTreePersister\(''/''\);(\s*\$kdTreeTmpFileName = [^\n]+\s*\$persister->convert\(\$tree, )\$kdTreeTmpFileName\);'; to = 'new FSTreePersister(sys_get_temp_dir());$1basename($kdTreeTmpFileName));' }
  # leaves out the settings pages a home doesn't need, see runtime/php/windows.php
  @{ class = 'OCA\Settings\Controller\CommonSettingsTrait'; file = 'apps/settings/lib/Controller/CommonSettingsTrait.php'; from = 'foreach \(\$prioritizedSections as \$section\) \{'; to = "`$0`n`t`t`t`tif (!in_array(`$section->getID(), \NextcloudServer\SETTINGS_PAGES[`$type] ?? [], true)) {`n`t`t`t`t`tcontinue;`n`t`t`t`t}" }
  # a full path starts with a drive here
  @{ class = 'OC_Util'; file = 'lib/private/legacy/OC_Util.php'; from = '\$dataDirectory\[0\] !== ''/'''; to = "preg_match('#^[A-Za-z]:/#', `$dataDirectory) !== 1" }
  # moves between folders by treating the whole computer as one folder named "/", which has no place for drives
  @{ class = 'OC\Files\Storage\Local'; file = 'lib/private/Files/Storage/Local.php'; from = '\$fullPath = \$this->datadir \. \$path;'; to = "if (`$this->datadir === '/' && preg_match('#^[A-Za-z]:/#', `$path) === 1) {`n`t`t`treturn `$path;`n`t`t}`n`n`t`t`$0" }
  @{ class = ''; file = 'lib/composer/composer/ClassLoader.php'; from = 'public function findFile\(\$class\)\s*\{'; to = "`$0`n        if (isset(\NextcloudServer\CORRECTED[`$class])) {`n            return \NextcloudServer\CORRECTED[`$class];`n        }`n" }
)
$list = foreach ($correction in $corrections) {
  $code = [IO.File]::ReadAllText("$Out/nextcloud/$($correction.file)")
  if ([regex]::Matches($code, $correction.from).Count -ne 1) { throw "$($correction.file) is not as expected" }
  $name = Split-Path $correction.file -Leaf
  [IO.File]::WriteAllText("$Out/corrected/$name", [regex]::Replace($code, $correction.from, $correction.to))
  php -l "$Out/corrected/$name" | Out-Null
  if ($correction.class) { "`t'$($correction.class.Replace('\', '\\'))' => __DIR__ . '/$name'," }
}
[IO.File]::WriteAllText("$Out/corrected/classes.php", "<?php`n`n// Made by build/base.ps1.`n`nnamespace NextcloudServer;`n`nconst CORRECTED = [`n$($list -join "`n")`n];`n")

# On Windows, PHP says that the folder above "/name" is "\". Nextcloud goes up until it reaches "/", which then never
# comes. So every namespace that asks for the folder above gets a dirname() of its own that answers as on Linux.
$spaces = [Collections.Generic.SortedSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($file in grep -rlE '\bdirname\(' "$Out/nextcloud" "$Out/corrected" --include=*.php) {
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
Remove-Item "$Out/php/dev", "$Out/php/phpdbg.exe", "$Out/php/php8embed.lib" -Recurse -ErrorAction SilentlyContinue

# PHP looks for OpenSSL's settings in a folder most PCs don't have. runtime/php.mjs points it to this copy.
if (-not (Test-Path "$Out/php/extras/ssl/openssl.cnf")) { throw 'PHP came without openssl.cnf' }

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
  neededApps = @('files_external', 'thispc')
  extraApps = @($versions.apps.id)
  allApps = @($kept) + @('thispc')
}
$bundle | ConvertTo-Json | Set-Content "$Out/bundle.json"
Get-ChildItem $Out -Directory | ForEach-Object { '{0,-10} {1,6:n0} MB' -f $_.Name, ((Get-ChildItem $_ -Recurse -File | Measure-Object Length -Sum).Sum / 1MB) }
