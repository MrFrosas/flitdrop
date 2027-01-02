# Construit et signe ce qui met Flitdrop au premier niveau du clic droit de
# Windows 11 et dans « Partager » : flitdrop-menu.dll, flitdrop-partage.exe et
# flitdrop-menu.msix, posés dans apps/desktop/win-menu/out. electron-builder les
# copie ensuite à côté de Flitdrop.exe (extraFiles, electron-builder.yml).
#
#   pwsh apps/desktop/win-menu/build.ps1            (CI et release)
#   pwsh apps/desktop/win-menu/build.ps1 -Essais    (en plus : programmes de test)
#
# Demande Visual Studio (C++), le kit Windows et les variables AZURE_* de la
# signature, la même que celle d'electron-builder.yml.
param([switch]$Essais)
$ErrorActionPreference = 'Stop'
$ici = $PSScriptRoot
$bureau = Split-Path $ici
$version = (Get-Content (Join-Path $bureau 'package.json') -Raw | ConvertFrom-Json).version -replace '-.*$', ''
$out = Join-Path $ici 'out'
$tmp = Join-Path $ici 'obj'
Remove-Item -Recurse -Force $out, $tmp -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $out, $tmp, (Join-Path $tmp 'msix\images') | Out-Null

# ---------- outils ----------
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $vs) { throw 'Visual Studio (C++) introuvable' }
# les variables de vcvars64 (INCLUDE, LIB, PATH) passent dans cette session
cmd /c "`"$vs\VC\Auxiliary\Build\vcvars64.bat`" >nul && set" | ForEach-Object {
  if ($_ -match '^(INCLUDE|LIB|LIBPATH|PATH|WindowsSdkVerBinPath)=(.*)$') { Set-Item "env:$($Matches[1])" $Matches[2] }
}
$makeappx = Join-Path $env:WindowsSdkVerBinPath 'x64\makeappx.exe'
if (-not (Test-Path $makeappx)) { throw "makeappx introuvable : $makeappx" }
function Executer([string]$outil, [string[]]$options) {
  & $outil @options | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "$(Split-Path $outil -Leaf) a échoué ($LASTEXITCODE)" }
}

# ---------- signature ----------
foreach ($v in 'AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET') {
  if (-not [Environment]::GetEnvironmentVariable($v)) { throw "$v manque : rien ne peut être signé" }
}
if (-not (Get-Module -ListAvailable TrustedSigning | Where-Object Version -eq '0.4.1')) {
  Install-Module -Name TrustedSigning -RequiredVersion 0.4.1 -Force -Repository PSGallery -Scope CurrentUser
}
Import-Module TrustedSigning -RequiredVersion 0.4.1
function Signer([string]$fichier) {
  Invoke-TrustedSigning -Endpoint 'https://eus.codesigning.azure.net/' -CodeSigningAccountName 'flitdrop-signing' -CertificateProfileName 'flitdrop' `
    -FileDigest SHA256 -TimestampRfc3161 'http://timestamp.acs.microsoft.com' -TimestampDigest SHA256 -Files $fichier | Out-Host
  $s = Get-AuthenticodeSignature $fichier
  if ($s.Status -ne 'Valid') { throw "signature de $(Split-Path $fichier -Leaf) : $($s.Status) $($s.StatusMessage)" }
  return $s.SignerCertificate.Subject
}

# ---------- DLL et programme de partage ----------
function Version-Rc([string]$nom, [string]$texte) {
  $v = ($version -replace '\.', ',') + ',0'
  $type = if ($nom -like '*.dll') { '0x2L' } else { '0x1L' }
  $rc = Join-Path $tmp "$nom.rc"
  @"
#include <winver.h>
1 VERSIONINFO
FILEVERSION $v
PRODUCTVERSION $v
FILEOS 0x40004L
FILETYPE $type
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "040904B0"
    BEGIN
      VALUE "CompanyName", "CC's Global"
      VALUE "FileDescription", "$texte"
      VALUE "FileVersion", "$version"
      VALUE "OriginalFilename", "$nom"
      VALUE "ProductName", "Flitdrop"
      VALUE "ProductVersion", "$version"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x409, 1200
  END
END
"@ | Set-Content -Encoding ascii $rc
  Executer 'rc.exe' @('/nologo', "/fo$tmp\$nom.res", $rc)
  return "$tmp\$nom.res"
}
# CRT statique (/MT) : rien à installer chez la personne
$cl = @('/nologo', '/O1', '/W4', '/wd4324', '/MT', '/GS', '/guard:cf', '/std:c++20', '/permissive-', '/EHsc', '/utf-8', '/DUNICODE', '/D_UNICODE', '/DNDEBUG', "/Fo$tmp\")
$lien = @('/link', '/NOLOGO', '/INCREMENTAL:NO', '/guard:cf', '/DYNAMICBASE', '/NXCOMPAT', '/MACHINE:X64')
$libs = @('shell32.lib', 'shlwapi.lib', 'ole32.lib', 'user32.lib', 'runtimeobject.lib')
$dll = Join-Path $out 'flitdrop-menu.dll'
$exe = Join-Path $out 'flitdrop-partage.exe'
Executer 'cl.exe' ($cl + @('/LD', "$ici\menu.cpp", (Version-Rc 'flitdrop-menu.dll' 'Flitdrop'), "/Fe$dll") + $lien + @("/DEF:$ici\menu.def", "/IMPLIB:$tmp\menu.lib") + $libs)
Executer 'cl.exe' ($cl + @("$ici\partage.cpp", (Version-Rc 'flitdrop-partage.exe' 'Flitdrop'), "/Fe$exe") + $lien + @('/SUBSYSTEM:WINDOWS') + $libs + @('windowsapp.lib'))
if ($Essais) {
  Executer 'cl.exe' ($cl + @("$ici\essai\essai.cpp", "/Fe$tmp\essai.exe") + $lien + @('/SUBSYSTEM:CONSOLE') + $libs + @('windowsapp.lib'))
  Executer 'cl.exe' ($cl + @("$ici\essai\faux.cpp", "/Fe$tmp\Flitdrop.exe") + $lien + @('/SUBSYSTEM:WINDOWS') + $libs)
}
$sujet = Signer $dll
if ((Signer $exe) -ne $sujet) { throw 'deux signataires différents' }

# ---------- paquet ----------
# L'éditeur du manifeste doit être le sujet du certificat, au caractère près :
# il est lu dans la DLL qui vient d'être signée.
Write-Host "éditeur du paquet : $sujet"
$xml = Get-Content (Join-Path $ici 'AppxManifest.xml') -Raw
$xml = $xml.Replace('@PUBLISHER@', [Security.SecurityElement]::Escape($sujet)).Replace('@VERSION@', "$version.0")
[IO.File]::WriteAllText("$tmp\msix\AppxManifest.xml", $xml)
$icone = Join-Path $bureau 'build\icon.png'
if (-not (Test-Path $icone)) { Executer 'node' @((Join-Path $bureau 'gen-icon.mjs')) }
Add-Type -AssemblyName System.Drawing
$source = [Drawing.Image]::FromFile($icone)
# « targetsize » : les petites icônes des menus et de « Partager »
$images = @(@('StoreLogo', 50), @('Square44x44Logo', 44), @('Square150x150Logo', 150))
foreach ($t in 16, 20, 24, 32, 48, 256) { $images += , @("Square44x44Logo.targetsize-$t", $t); $images += , @("Square44x44Logo.targetsize-${t}_altform-unplated", $t) }
foreach ($i in $images) {
  $b = [Drawing.Bitmap]::new($i[1], $i[1])
  $g = [Drawing.Graphics]::FromImage($b)
  $g.InterpolationMode = 'HighQualityBicubic'
  $g.PixelOffsetMode = 'HighQuality'
  $g.DrawImage($source, 0, 0, $i[1], $i[1])
  $b.Save("$tmp\msix\images\$($i[0]).png", [Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $b.Dispose()
}
$source.Dispose()
$makepri = Join-Path $env:WindowsSdkVerBinPath 'x64\makepri.exe'
Executer $makepri @('createconfig', '/o', '/cf', "$tmp\pri.xml", '/dq', 'en-US')
Executer $makepri @('new', '/o', '/pr', "$tmp\msix", '/cf', "$tmp\pri.xml", '/mn', "$tmp\msix\AppxManifest.xml", '/of', "$tmp\msix\resources.pri")
# pour un paquet posé à côté de l'app, Windows cherche les icônes dans le
# dossier d'installation, pas dans le paquet
Copy-Item -Recurse "$tmp\msix\images", "$tmp\msix\resources.pri" $out
$msix = Join-Path $out 'flitdrop-menu.msix'
# /nv : la DLL et le programme ne sont pas dans le paquet, makeappx les
# chercherait ; Windows vérifie le manifeste à l'inscription
Executer $makeappx @('pack', '/o', '/nv', '/h', 'SHA256', '/d', "$tmp\msix", '/p', $msix)
if ((Signer $msix) -ne $sujet) { throw 'deux signataires différents' }
Get-ChildItem $out | Format-Table Name, Length | Out-Host
