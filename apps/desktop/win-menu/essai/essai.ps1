# Essais du menu de Windows 11 (workflow win-menu.yml, après build.ps1 -Essais).
#   essai.ps1 faux       le paquet signé, avec un faux Flitdrop.exe qui note ce qu'il reçoit
#   essai.ps1 installe   l'installeur complet : inscription au lancement, mise à jour, désinstallation
param([ValidateSet('faux', 'installe')][string]$Partie)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ici = Split-Path $PSScriptRoot
$essai = Join-Path $ici 'obj\essai.exe'
$nom = 'CCsGlobal.Flitdrop.Menu'
$liste = Join-Path $env:USERPROFILE '.flitdrop\menu\liste-windows.txt'

function Exiger([bool]$vrai, [string]$quoi) {
  if (-not $vrai) { throw "ECHEC : $quoi" }
  Write-Host "  ok : $quoi"
}
function PS5([string]$script) { powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "`$ProgressPreference='SilentlyContinue'; $script" }
function Paquet { @(PS5 "(Get-AppxPackage -Name $nom).PackageFullName") -join '' }
function Essai([string[]]$options) {
  $r = @(& $essai @options)
  $r | ForEach-Object { Write-Host "    $_" }
  if ($LASTEXITCODE -ne 0) { throw "ECHEC : essai.exe $($options[0]) ($LASTEXITCODE)" }
  return $r
}
function Attendre([scriptblock]$test, [int]$secondes, [string]$quoi) {
  for ($i = 0; $i -lt $secondes * 2; $i++) {
    if (& $test) { Write-Host "  ok : $quoi ($($i / 2) s)"; return }
    Start-Sleep -Milliseconds 500
  }
  throw "ECHEC : $quoi (attendu $secondes s)"
}

# fichiers aux noms difficiles
$dossier = Join-Path $env:RUNNER_TEMP "Été & Noël (100%) d'Léa"
New-Item -ItemType Directory -Force $dossier | Out-Null
$fichiers = @('photo de vacances.jpg', 'Léa & Tom.txt', "l'été 100% ^ça^ !.pdf", '“guillemets” à 5 €.txt', '日本語 %PATH%.txt', '-option --to=pirate.txt') | ForEach-Object {
  $f = Join-Path $dossier $_
  [IO.File]::WriteAllText($f, 'essai')
  $f
}
$sousDossier = Join-Path $dossier 'sous dossier'
New-Item -ItemType Directory -Force $sousDossier | Out-Null

if ($Partie -eq 'faux') {
  $racine = Join-Path $env:RUNNER_TEMP 'faux Flitdrop'
  $menu = Join-Path $racine 'win-menu'
  $recu = Join-Path $racine 'recu'
  New-Item -ItemType Directory -Force $menu, (Split-Path $liste) | Out-Null
  Copy-Item (Join-Path $ici 'out\*') $menu
  Copy-Item (Join-Path $ici 'obj\Flitdrop.exe') $racine
  function Recu([string]$quoi) {
    Attendre { @(Get-ChildItem $recu -Filter *.txt -ErrorAction SilentlyContinue).Count -gt 0 } 20 $quoi
    $r = @([IO.File]::ReadAllLines((Get-ChildItem $recu -Filter *.txt)[0].FullName))
    Remove-Item "$recu\*"
    $r | Select-Object -First 9 | ForEach-Object { Write-Host "    reçu : $_" }
    return $r
  }
  function Liste([string[]]$lignes) { [IO.File]::WriteAllText($liste, (($lignes -join "`n") + "`n")) }
  $deux = @('Flitdrop', "Ab_c-1234`tiPhone de Léa", "pc_5678`tPC « Tom & Jerry »", "a b`tidentifiant refusé")

  Write-Host '== inscription du paquet =='
  PS5 "Add-AppxPackage -Path '$menu\flitdrop-menu.msix' -ExternalLocation '$menu'"
  PS5 "Get-AppxPackage -Name $nom | Format-List Name, Publisher, Version, PackageFullName, InstallLocation, Status, SignatureKind"
  Exiger ((Paquet) -like "$nom*") 'paquet inscrit (Get-AppxPackage)'
  $famille = PS5 "(Get-AppxPackage -Name $nom).PackageFamilyName"
  $manifeste = [xml]((PS5 "(Get-AppxPackage -Name $nom | Get-AppxPackageManifest).OuterXml") -join "`n")
  $ext = @($manifeste.Package.Applications.Application.Extensions.ChildNodes | ForEach-Object { $_.Category })
  Write-Host "    extensions : $($ext -join ', ')"
  Exiger ($ext -contains 'windows.shareTarget' -and $ext -contains 'windows.fileExplorerContextMenus' -and $ext -contains 'windows.comServer') 'les trois extensions sont déclarées'

  foreach ($source in "$menu\flitdrop-menu.dll", 'paquet') {
    Write-Host "== menu, source : $source =="
    Liste $deux
    $r = Essai (@('menu', $source, '1') + $fichiers)
    Exiger ($r -contains 'titre=Flitdrop' -and $r -contains 'drapeaux=1') 'plusieurs appareils : sous-menu'
    Exiger ((@($r | Where-Object { $_ -like 'sous=*' }) -join '|') -eq 'sous=iPhone de Léa|sous=PC « Tom & Jerry »') 'une ligne par appareil, identifiant douteux refusé'
    $a = @(Recu 'Flitdrop.exe lancé')
    Exiger ($a[0] -eq 'aucune') 'Flitdrop tourne sans identité de paquet'
    Exiger ((($a | Select-Object -Skip 1) -join '|') -ceq ((@('--to=pc_5678') + $fichiers) -join '|')) 'bon appareil et bons chemins'

    Liste @('Flitdrop', "Ab_c-1234`tEnvoyer vers iPhone de Léa")
    $r = Essai @('menu', $source, 'direct', $sousDossier)
    Exiger ($r -contains 'titre=Envoyer vers iPhone de Léa' -and $r -contains 'drapeaux=0') 'un seul appareil : commande directe'
    Exiger ((((Recu 'Flitdrop.exe lancé') | Select-Object -Skip 1) -join '|') -ceq "--to=Ab_c-1234|$sousDossier") 'dossier envoyé'
  }

  Write-Host '== 600 fichiers =='
  $beaucoup = Join-Path $dossier 'beaucoup'
  New-Item -ItemType Directory -Force $beaucoup | Out-Null
  $six = 1..600 | ForEach-Object { $f = Join-Path $beaucoup "fichier numéro $_ avec un nom assez long pour dépasser la limite.txt"; [IO.File]::WriteAllText($f, 'x'); $f }
  $arobase = Join-Path $env:RUNNER_TEMP 'six.txt'
  [IO.File]::WriteAllText($arobase, (($six -join "`n") + "`n"))
  $null = Essai @('menu', 'paquet', 'direct', "@$arobase")
  $a = @(Recu 'Flitdrop.exe lancé')
  Exiger ($a.Count -eq 3 -and $a[2] -match '^--envoi=[0-9A-F-]{36}$') 'chemins déposés dans un fichier'
  $env:ARGS_JSON = ConvertTo-Json @($a | Select-Object -Skip 1)
  $lu = node -e "const c=require(process.argv[1]);const r=c.parseShareArgs(['exe',...JSON.parse(process.env.ARGS_JSON)]);console.log(r.to+' '+r.paths.length+' '+r.paths.every(p=>require('fs').existsSync(p)))" (Resolve-Path "$ici\..\..\..\packages\core\dist\flitdrop.cjs")
  Exiger ($lu -eq 'Ab_c-1234 600 true') "le coeur relit les 600 fichiers : $lu"
  Exiger (@(Get-ChildItem (Split-Path $liste) -Filter 'envoi-*').Count -eq 0) 'dépôt effacé après lecture'

  Write-Host '== Partager =='
  $null = Essai (@('partage', "$racine\Flitdrop.exe") + $fichiers)
  Exiger ((((Recu 'Flitdrop.exe lancé') | Select-Object -Skip 1) -join '|') -ceq ($fichiers -join '|')) 'les fichiers partagés arrivent'
  $null = Essai @('activer', "$famille!Flitdrop")
  $a = @(Recu 'le programme de partage, lancé par Windows, lance Flitdrop')
  Exiger ($a[0] -eq 'aucune' -and $a.Count -eq 1) 'Flitdrop tourne sans identité de paquet'

  Write-Host "== Afficher plus d'options (pour information) =="
  & $essai classique $fichiers[0]

  Write-Host '== vrai Explorateur (pour information : dépend du bureau du serveur) =='
  Liste $deux
  # l'ancien menu (registre) à côté du nouveau, comme chez une vraie personne
  $reg = 'HKCU\Software\Classes\*\shell\Flitdrop'
  reg.exe add $reg /v MUIVerb /d 'Ancien Flitdrop' /f | Out-Null
  reg.exe add "$reg\command" /ve /d "`"$racine\Flitdrop.exe`" `"%1`"" /f | Out-Null
  try { & "$PSScriptRoot\explorateur.ps1" -Fichier $fichiers[1] -Images (Join-Path $ici 'obj\captures') -Recu $recu } catch { Write-Host "    explorateur : $_" }
  reg.exe delete $reg /f | Out-Null

  Write-Host '== retrait =='
  PS5 "Get-AppxPackage -Name $nom | Remove-AppxPackage"
  Exiger ((Paquet) -eq '') 'paquet retiré'
  Remove-Item $liste
  return
}

# ---------- installeur complet ----------
$env:FLITDROP_NO_TELEMETRY = '1'
$env:FLITDROP_HOME = Join-Path $env:RUNNER_TEMP 'fd-win-menu'
$guid = '13d66c6d-ea8b-5233-a385-4233ab80b29d'
$setup = (Get-ChildItem (Join-Path $ici '..\release\Flitdrop-Setup-*.exe'))[0].FullName
function Installer {
  $p = Start-Process $setup -ArgumentList '/S' -Wait -PassThru
  Exiger ($p.ExitCode -eq 0) 'installation silencieuse'
  return (Get-ItemProperty "HKCU:\Software\$guid").InstallLocation
}
function Fermer { Get-Process Flitdrop -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep 2 }
function Lancer { Start-Process (Join-Path $loc 'Flitdrop.exe') -ArgumentList '--hidden' }

Write-Host '== installation et premier lancement =='
$loc = Installer
Get-ChildItem "$loc\win-menu" | Format-Table Name, Length | Out-Host
foreach ($f in 'flitdrop-menu.dll', 'flitdrop-partage.exe', 'flitdrop-menu.msix') {
  Exiger ((Get-AuthenticodeSignature "$loc\win-menu\$f").Status -eq 'Valid') "$f installé et signé"
}
Exiger ((Paquet) -eq '') 'rien d''inscrit avant le lancement'
Lancer
$marque = "$loc\win-menu\inscrit"
Attendre { Test-Path $marque } 120 'inscrit au lancement'
$avant = Paquet
Exiger ($avant -like "$nom*") "paquet inscrit : $avant"
Write-Host "    liste : $((Get-Content $liste -Encoding utf8) -join ' | ')"
Exiger (Test-Path -LiteralPath 'HKCU:\Software\Classes\*\shell\Flitdrop\command') 'ancien menu toujours là'

Write-Host '== second lancement : rien à refaire =='
$date = (Get-Item $marque).LastWriteTimeUtc
Fermer; Lancer; Start-Sleep 20
Exiger ((Get-Item $marque).LastWriteTimeUtc -eq $date) 'pas de nouvelle inscription'

Write-Host '== clic, Flitdrop fermé =='
Fermer
$null = Essai @('menu', 'paquet', 'direct', $fichiers[1])
Attendre { @(Get-Process Flitdrop -ErrorAction SilentlyContinue).Count -gt 0 } 30 'le vrai Flitdrop démarre'
$premier = (Get-Process Flitdrop | Sort-Object StartTime)[0].Id
Exiger ((Essai @('identite', "$premier")) -contains 'identite=aucune') 'sans identité de paquet (sinon il se croirait venu du Store)'

Write-Host '== mise à jour pendant que Windows tient la DLL =='
$tient = Start-Process $essai -ArgumentList 'garder', '120' -PassThru -WindowStyle Hidden
Start-Sleep 3
$null = Installer
Exiger (Test-Path "$loc\win-menu\flitdrop-menu.dll") 'DLL remplacée'
if (-not $tient.HasExited) { $tient | Stop-Process -Force }
Fermer; Lancer
Attendre { Test-Path $marque } 120 'inscrit de nouveau après la mise à jour'
Exiger ((Paquet) -like "$nom*") 'paquet inscrit'

Write-Host '== désinstallation =='
Fermer
$null = Essai @('menu', 'paquet', '-', $fichiers[1])
$des = (Get-ChildItem $loc -Filter 'Uninstall*.exe')[0].FullName
Start-Process $des -ArgumentList '/S' -Wait
Attendre { -not (Test-Path "$loc\win-menu") } 90 'dossier effacé'
Exiger ((Paquet) -eq '') 'paquet retiré'
Exiger (-not (Test-Path -LiteralPath 'HKCU:\Software\Classes\*\shell\Flitdrop')) 'ancien menu retiré'
