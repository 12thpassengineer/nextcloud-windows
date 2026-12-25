; Makes Nextcloud-Server-Setup.exe. Usage: ISCC /DApp=<assembled app folder> /O<output folder> installer.iss
; It installs for the current user only, so it needs no administrator password.

#ifndef App
  #error Pass the assembled app folder with /DApp=
#endif

[Setup]
AppId={{B0B7B6B4-6A0E-4C53-9A57-0C9A3F1D7E62}
AppName=Nextcloud Server
AppVersion=35.0.4
AppVerName=Nextcloud Server
VersionInfoVersion=35.0.4.0
AppPublisherURL=https://github.com/12thpassengineer/nextcloud-windows
; not "Nextcloud", which is where Nextcloud's own sync program goes
DefaultDirName={autopf}\Nextcloud Server
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.18362
; the name NextcloudServer.exe holds while it runs
AppMutex=NextcloudForWindows
OutputBaseFilename=Nextcloud-Server-Setup
SetupIconFile=build\favicon.ico
UninstallDisplayIcon={app}\NextcloudServer.exe
LicenseFile=LICENSE
WizardStyle=modern
Compression=lzma2/normal
SolidCompression=yes
LZMANumBlockThreads=4

[Tasks]
Name: desktopicon; Description: "Put Nextcloud Server on the desktop"; Flags: unchecked

[InstallDelete]
; files an older version had and this one does not
Type: filesandordirs; Name: "{app}\nextcloud"
Type: filesandordirs; Name: "{app}\php"
Type: filesandordirs; Name: "{app}\runtime"
Type: filesandordirs; Name: "{app}\ui"

[Files]
Source: "{#App}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Nextcloud Server"; Filename: "{app}\NextcloudServer.exe"
Name: "{autodesktop}\Nextcloud Server"; Filename: "{app}\NextcloudServer.exe"; Tasks: desktopicon

[Registry]
; the startup entry, which the app itself adds if the user asks for it
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "Nextcloud Server"; Flags: uninsdeletevalue dontcreatekey

[Run]
Filename: "{app}\NextcloudServer.exe"; Description: "Open Nextcloud Server"; Flags: nowait postinstall skipifsilent

[Messages]
ConfirmUninstall=Remove Nextcloud Server from this PC?%n%nYour files and Nextcloud's database stay where they are.
