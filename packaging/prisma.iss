; Inno Setup script for Prisma – called by build.ps1 -Installer
; ISCC /DAppVersion=2.0.0 /DSourceDir=..\dist\Prisma /O..\dist prisma.iss
#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef SourceDir
  #define SourceDir "..\dist\Prisma"
#endif

[Setup]
AppId={{6A4D8E2B-0C5E-4E37-9C1B-3F2A8D7E91C4}
AppName=Prisma RGB Studio
AppVersion={#AppVersion}
AppPublisher=paulhoehne2006-a11y
DefaultDirName={localappdata}\Programs\Prisma
DefaultGroupName=Prisma
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputBaseFilename=Prisma-Setup-{#AppVersion}
SetupIconFile=..\ui\prisma.ico
UninstallDisplayIcon={app}\Prisma.exe
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ArchitecturesInstallIn64BitMode=x64compatible

[Languages]
Name: "german"; MessagesFile: "compiler:Languages\German.isl"

[Tasks]
Name: "desktopicon"; Description: "Desktop-Verknüpfung anlegen"; GroupDescription: "Verknüpfungen:"
Name: "autostart"; Description: "Mit Windows starten (minimiert im Infobereich)"; GroupDescription: "Start:"; Flags: unchecked

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\Prisma"; Filename: "{app}\Prisma.exe"
Name: "{autodesktop}\Prisma"; Filename: "{app}\Prisma.exe"; Tasks: desktopicon
Name: "{userstartup}\Prisma"; Filename: "{app}\Prisma.exe"; Parameters: "--minimized"; Tasks: autostart

[Run]
Filename: "{app}\Prisma.exe"; Description: "Prisma jetzt starten"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "{cmd}"; Parameters: "/C taskkill /IM Prisma.exe /F"; Flags: runhidden; RunOnceId: "KillPrisma"
