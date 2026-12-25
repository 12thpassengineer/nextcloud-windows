# Nextcloud Server for Windows

Runs the official Nextcloud server on a Windows PC, without Docker, Linux or anything else to install.

| Folder | What is in it |
| --- | --- |
| `host` | `NextcloudServer.exe`: the window, the tray icon, and the processor and memory limits |
| `runtime` | The engine, which starts and stops the database, cache, PHP and web server |
| `runtime/php` | What Nextcloud needs to run on Windows, loaded before it, so its own files stay unchanged |
| `ui` | The pages in the window |
| `app/thispc` | A Nextcloud app: the storage limit, and the usage of this PC for admins |
| `build` | The exact versions of everything included, and the scripts that put them together |
| `checks` | What GitHub does with the finished app before the installer is published |

Everything is built and checked on GitHub, in the "Windows app" workflow. A run that passes puts the installer on the
releases page.

To move to a newer Nextcloud, change the versions and hashes in `build/versions.json`, and the version in
`host/NextcloudServer.csproj`, `installer.iss` and the icon's address in the workflow. The app then updates the database
at its first start, after saving a copy of it.
