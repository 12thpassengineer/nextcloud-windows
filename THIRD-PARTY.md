# Programs included with Nextcloud Server for Windows

This app runs the official Nextcloud 35.0.4 release without changing its files, and is licensed under the GNU Affero
General Public License v3. It is not made or supported by Nextcloud GmbH, and Nextcloud is their trademark.

| Program | Used for | License |
| --- | --- | --- |
| [Nextcloud](https://nextcloud.com) and its Calendar, Contacts, Tasks, Notes, Deck, Mail, Team folders and Preview Generator apps | Everything on the website | AGPL v3 or later |
| [PHP](https://www.php.net), with the redis and imagick extensions | Running Nextcloud | PHP License |
| [ImageMagick](https://imagemagick.org) | Previews of iPhone photos and other pictures | ImageMagick License |
| [Caddy](https://caddyserver.com) | The web server | Apache 2.0 |
| [PostgreSQL](https://www.postgresql.org) | The database | PostgreSQL License |
| [Valkey](https://valkey.io) | Cache and file locks | BSD 3-Clause |
| [Cygwin/MSYS2 runtime](https://www.msys2.org) | Running Valkey on Windows | LGPL v3 with a linking exception |
| [FFmpeg, Jellyfin build](https://github.com/jellyfin/jellyfin-ffmpeg) | Previews of videos | GPL v3 |
| [Node.js](https://nodejs.org) | Starting and stopping the parts | MIT |
| [cppcryptfs](https://github.com/bailey27/cppcryptfs) | The encrypted vault | MIT |
| [Dokany](https://github.com/dokan-dev/dokany) | Showing the open vault as a drive | LGPL v3 and MIT |
| [Microsoft Edge WebView2](https://developer.microsoft.com/microsoft-edge/webview2) | Showing the window | BSD 3-Clause |

HEVC, the format of iPhone photos, is covered by patents in some countries. Check whether you need a license before you
give this app to other people.
