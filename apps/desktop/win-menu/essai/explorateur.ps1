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

if (-not (Get-Process explorer -ErrorAction SilentlyContinue)) { Start-Process explorer.exe; Start-Sleep 10 }
Ouvrir
Capture '1-menu'
$l = Lignes
$l | ForEach-Object { Write-Host "    menu : $($_.Current.Name)" }
$flit = @($l | Where-Object { $_.Current.Name -like '*Flitdrop*' })
Write-Host "    lignes Flitdrop au premier niveau : $($flit.Count)"
if ($flit.Count -eq 0) { return }
Cliquer $flit[0]
Start-Sleep 3
Capture '2-sous-menu'
$sous = @(Lignes | Where-Object { $_.Current.Name -like '*Jerry*' })
$sous | ForEach-Object { Write-Host "    sous-menu : $($_.Current.Name)" }
if ($sous.Count -gt 0) {
  Cliquer $sous[0]
  Start-Sleep 4
  Get-ChildItem $Recu -Filter *.txt -ErrorAction SilentlyContinue | ForEach-Object { Get-Content $_.FullName -Encoding utf8 | ForEach-Object { Write-Host "    reçu : $_" } }
  Remove-Item "$Recu\*" -ErrorAction SilentlyContinue
}
Fermer
Ouvrir
$plus = @(Lignes | Where-Object { $_.Current.Name -match '^(Show more|Afficher plus)' })
if ($plus.Count -gt 0) {
  Cliquer $plus[0]
  Start-Sleep 4
  Capture '3-plus-options'
  Lignes | ForEach-Object { Write-Host "    plus d'options : $($_.Current.Name)" }
  Fermer
}
Ouvrir
$partager = @(Lignes | Where-Object { $_.Current.Name -match '^(Share|Partager)' })
if ($partager.Count -eq 0) { Write-Host '    pas de ligne Partager'; return }
Cliquer $partager[0]
Start-Sleep 10
Capture '4-partager'
$tout = $A::RootElement.FindAll($vue::Descendants, [Windows.Automation.PropertyCondition]::new($A::NameProperty, 'Flitdrop'))
Write-Host "    éléments « Flitdrop » à l'écran : $($tout.Count)"
foreach ($e in $tout) { Write-Host "    $($e.Current.ControlType.ProgrammaticName) $($e.Current.ClassName)" }
$cible = @($tout | Where-Object { $_.Current.ControlType.ProgrammaticName -match 'ListItem|Button' })
if ($cible.Count -gt 0) {
  Cliquer $cible[0]
  Start-Sleep 6
  Capture '5-partage-fait'
  Get-ChildItem $Recu -Filter *.txt -ErrorAction SilentlyContinue | ForEach-Object { Get-Content $_.FullName -Encoding utf8 | ForEach-Object { Write-Host "    reçu : $_" } }
}
