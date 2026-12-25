# Shows the end of every log, for when a check fails.
Get-ChildItem "$env:RUNNER_TEMP\work", 'V:\Nextcloud\system' -Recurse -Include *.log -ErrorAction SilentlyContinue | Where-Object { $_.FullName -notmatch '\\(window\\EBWebView|database\\pg)' } | ForEach-Object {
  "===== $($_.FullName)"
  Get-Content $_ | Where-Object { $_ -notmatch 'reportUsage|says usage|engine says app-' } | Select-Object -Last 25 | ForEach-Object { $_.Substring(0, [Math]::Min(1200, $_.Length)) }
}
