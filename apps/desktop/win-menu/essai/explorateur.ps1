# Ouvre le vrai menu de l'Explorateur sur un fichier, comme une personne :
# clic droit sur le fichier, puis lecture du menu par l'accessibilité de Windows.
# Captures d'écran dans $Images. Appelé par essai.ps1, seulement sur un
# serveur de test (il ferme les fenêtres de l'Explorateur).
param([string]$Fichier, [string]$Images, [string]$Recu)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
New-Item -ItemType Directory -Force $Images | Out-Null
$A = [Windows.Automation.AutomationElement]
$vue = [Windows.Automation.TreeScope]
Add-Type -Namespace Essai -Name Ecran -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern void mouse_event(uint f, int x, int y, uint d, System.UIntPtr e);
'@
function Capture([string]$n) {
  $r = [Windows.Forms.Screen]::PrimaryScreen.Bounds
  $b = [Drawing.Bitmap]::new($r.Width, $r.Height)
  [Drawing.Graphics]::FromImage($b).CopyFromScreen($r.Location, [Drawing.Point]::Empty, $r.Size)
  $b.Save((Join-Path $Images "$n.png"))
  Write-Host "    capture $n ($($r.Width) x $($r.Height))"
}
function Lignes {
  $c = [Windows.Automation.PropertyCondition]::new($A::ControlTypeProperty, [Windows.Automation.ControlType]::MenuItem)
  @($A::RootElement.FindAll($vue::Descendants, $c))
}
function Cliquer($e, [switch]$Droit) {
  $r = $e.Current.BoundingRectangle
  $null = [Essai.Ecran]::SetCursorPos([int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2))
  Start-Sleep -Milliseconds 300
  [Essai.Ecran]::mouse_event($(if ($Droit) { 8 } else { 2 }), 0, 0, 0, [UIntPtr]::Zero)
  [Essai.Ecran]::mouse_event($(if ($Droit) { 16 } else { 4 }), 0, 0, 0, [UIntPtr]::Zero)
}
function Ouvrir {
  Start-Process explorer.exe "`"$(Split-Path $Fichier)`""
  Start-Sleep 8
  $c = [Windows.Automation.PropertyCondition]::new($A::ClassNameProperty, 'CabinetWClass')
  $f = $A::RootElement.FindFirst($vue::Children, $c)
  if (-not $f) { Capture 'sans-fenetre'; throw 'aucune fenêtre de l''Explorateur' }
  $null = [Essai.Ecran]::SetForegroundWindow([IntPtr]$f.Current.NativeWindowHandle)
  Start-Sleep 1
  $nom = [IO.Path]::GetFileNameWithoutExtension($Fichier)
  $li = [Windows.Automation.PropertyCondition]::new($A::ControlTypeProperty, [Windows.Automation.ControlType]::ListItem)
  $un = @($f.FindAll($vue::Descendants, $li) | Where-Object { $_.Current.Name -like "$nom*" })
  if ($un.Count -eq 0) { Capture 'sans-fichier'; throw 'fichier introuvable dans la fenêtre' }
  Cliquer $un[0] -Droit
  Start-Sleep 5
}
function Fermer { [Windows.Forms.SendKeys]::SendWait('{ESC}{ESC}{ESC}'); Start-Sleep 1 }

function Exiger([bool]$vrai, [string]$quoi) {
  if (-not $vrai) { Capture 'echec'; throw "ECHEC : $quoi" }
  Write-Host "  ok : $quoi"
}
# le menu n'est lu qu'une fois par ligne : Windows le montre deux fois
function Nommees([string]$motif) { @(Lignes | Where-Object { $_.Current.Name -match $motif }) }
function Recu {
  for ($i = 0; $i -lt 30 -and -not (Test-Path "$Recu\*.txt"); $i++) { Start-Sleep -Milliseconds 500 }
  $r = @(Get-ChildItem $Recu -Filter *.txt | ForEach-Object { Get-Content $_.FullName -Encoding utf8 })
  Remove-Item "$Recu\*"
  $r | ForEach-Object { Write-Host "    reçu : $_" }
  return ($r -join '|')
}

if (-not (Get-Process explorer -ErrorAction SilentlyContinue)) { Start-Process explorer.exe; Start-Sleep 10 }
Ouvrir
Capture '1-menu'
Write-Host "    menu : $((Lignes | ForEach-Object { $_.Current.Name } | Select-Object -Unique) -join ' | ')"
$flit = Nommees 'Flitdrop'
$places = @($flit | ForEach-Object { "$($_.Current.BoundingRectangle)" } | Select-Object -Unique)
Exiger ($places.Count -eq 1 -and $flit[0].Current.Name -eq 'Flitdrop') 'une seule ligne Flitdrop, au premier niveau'
Cliquer $flit[0]
Start-Sleep 3
Capture '2-sous-menu'
$sous = Nommees 'Jerry'
Exiger ($sous.Count -gt 0 -and $sous[0].Current.Name -eq 'PC « Tom & Jerry »') 'sous-menu des appareils, « & » compris'
Cliquer $sous[0]
Exiger ((Recu) -eq "aucune|--to=pc_5678|$Fichier") 'le clic envoie le fichier au bon appareil'

Fermer
Ouvrir
Cliquer (Nommees '^(Show more|Afficher plus)')[0]
Start-Sleep 4
Capture '3-plus-options'

Fermer
Ouvrir
Cliquer (Nommees '^(Share with|Partager avec)')[0]
Start-Sleep 4
Capture '4-partager-avec'
$cible = @(Nommees '^Flitdrop$' | Where-Object { $_.Current.ClassName -eq 'MenuFlyoutItem' })
Exiger ($cible.Count -gt 0) '« Partager avec » propose Flitdrop'
Cliquer $cible[0]
Exiger ((Recu) -eq "aucune|$Fichier") 'le vrai partage de Windows remet le fichier à Flitdrop'
Start-Sleep 2
Capture '5-partage-fait'

Ouvrir
Cliquer (Nommees '^(Share|Partager)$')[0]
Start-Sleep 12
Capture '6-feuille-partager'
