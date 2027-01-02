// Morceaux communs au menu de l'Explorateur (menu.cpp) et au partage
// (partage.cpp) : où est Flitdrop.exe, la liste des appareils, le lancement.
//
// Le nom d'un appareil vient d'une autre machine : il ne sert que d'étiquette.
// Seul l'identifiant (lettres, chiffres, - et _) entre dans la commande.
#pragma once
#include <windows.h>
#include <shlobj.h>
#include <objbase.h>
#include <string>
#include <vector>

namespace flitdrop {

// Windows refuse une commande de plus de 32 767 caractères : au-delà de cette
// marge, les chemins passent par un petit fichier.
constexpr size_t COMMANDE_MAX = 30000;
constexpr size_t FICHIERS_MAX = 2000;
constexpr DWORD LISTE_MAX = 64 * 1024;

struct Appareil {
  std::wstring id;
  std::wstring texte;
};
struct Liste {
  std::wstring titre = L"Flitdrop";
  std::vector<Appareil> appareils;
};

// « any-device » : aucun destinataire choisi (voir ANY_DEVICE, shellmenu.ts)
inline const wchar_t* AUCUN = L"any-device";

inline std::wstring dossierMenu() {
  PWSTR p = nullptr;
  std::wstring r;
  if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_Profile, KF_FLAG_DEFAULT, nullptr, &p))) r = std::wstring(p) + L"\\.flitdrop\\menu\\";
  CoTaskMemFree(p);
  return r;
}

/** Flitdrop.exe : un dossier au-dessus de win-menu. */
inline std::wstring exeFlitdrop(HMODULE module) {
  std::wstring p(32768, L'\0');
  p.resize(GetModuleFileNameW(module, p.data(), static_cast<DWORD>(p.size())));
  for (int i = 0; i < 2; i++) {
    const size_t n = p.find_last_of(L'\\');
    if (n == std::wstring::npos) return L"";
    p.resize(n);
  }
  return p + L"\\Flitdrop.exe";
}

inline std::wstring depuisUtf8(const std::string& s) {
  const int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
  std::wstring r(n, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), r.data(), n);
  return r;
}
inline std::string versUtf8(const std::wstring& s) {
  const int n = WideCharToMultiByte(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0, nullptr, nullptr);
  std::string r(n, '\0');
  WideCharToMultiByte(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), r.data(), n, nullptr, nullptr);
  return r;
}

inline bool idValide(const std::wstring& id) {
  if (id.size() < 4 || id.size() > 64) return false;
  for (wchar_t c : id)
    if (!((c >= L'0' && c <= L'9') || (c >= L'A' && c <= L'Z') || (c >= L'a' && c <= L'z') || c == L'-' || c == L'_')) return false;
  return true;
}

/** Liste écrite par Flitdrop (windowsMenuList, shellmenu.ts) : le titre, puis
 *  une ligne « identifiant, tabulation, texte » par appareil. */
inline Liste lireListe() {
  Liste l;
  std::string brut;
  HANDLE f = CreateFileW((dossierMenu() + L"liste-windows.txt").c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, 0, nullptr);
  if (f != INVALID_HANDLE_VALUE) {
    brut.resize(LISTE_MAX);
    DWORD lu = 0;
    if (!ReadFile(f, brut.data(), LISTE_MAX, &lu, nullptr)) lu = 0;
    CloseHandle(f);
    brut.resize(lu);
  }
  const std::wstring texte = depuisUtf8(brut);
  bool premiere = true;
  for (size_t i = 0; i < texte.size();) {
    size_t fin = texte.find(L'\n', i);
    if (fin == std::wstring::npos) fin = texte.size();
    const std::wstring ligne = texte.substr(i, fin - i);
    i = fin + 1;
    if (premiere) {
      premiere = false;
      if (!ligne.empty()) l.titre = ligne;
      continue;
    }
    const size_t tab = ligne.find(L'\t');
    if (tab == std::wstring::npos || !idValide(ligne.substr(0, tab)) || tab + 1 == ligne.size()) continue;
    if (l.appareils.size() < 12) l.appareils.push_back({ligne.substr(0, tab), ligne.substr(tab + 1)});
  }
  return l;
}

/** Un argument entre guillemets, selon les règles de CommandLineToArgvW. */
inline std::wstring citer(const std::wstring& a) {
  std::wstring r = L"\"";
  size_t barres = 0;
  for (wchar_t c : a) {
    if (c == L'\\') {
      barres++;
      continue;
    }
    r.append(c == L'"' ? barres * 2 + 1 : barres, L'\\');
    barres = 0;
    r += c;
  }
  return r.append(barres * 2, L'\\') + L"\"";
}

/** Trop de fichiers pour une commande : un chemin par ligne, dans un fichier
 *  que Flitdrop lit une seule fois (parseShareArgs). Rend son identifiant. */
inline std::wstring deposer(const std::vector<std::wstring>& chemins) {
  GUID g;
  wchar_t t[40];
  if (FAILED(CoCreateGuid(&g)) || StringFromGUID2(g, t, 40) == 0) return L"";
  const std::wstring id(t + 1, 36);
  std::string data;
  for (const auto& c : chemins) data += versUtf8(c) + "\n";
  const std::wstring dossier = dossierMenu();
  SHCreateDirectoryExW(nullptr, dossier.c_str(), nullptr);
  const std::wstring fichier = dossier + L"envoi-" + id + L".txt";
  HANDLE f = CreateFileW(fichier.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, 0, nullptr);
  if (f == INVALID_HANDLE_VALUE) return L"";
  DWORD ecrit = 0;
  const bool ok = WriteFile(f, data.data(), static_cast<DWORD>(data.size()), &ecrit, nullptr) && ecrit == data.size();
  CloseHandle(f);
  if (!ok) DeleteFileW(fichier.c_str());
  return ok ? id : L"";
}

/** Lance Flitdrop.exe avec les fichiers, sans passer par un interpréteur. */
inline bool lancer(const std::wstring& exe, const std::wstring& id, std::vector<std::wstring> chemins) {
  if (exe.empty()) return false;
  if (chemins.size() > FICHIERS_MAX) chemins.resize(FICHIERS_MAX);
  std::wstring debut = citer(exe);
  if (idValide(id)) debut += L" --to=" + id;
  std::wstring commande = debut;
  for (const auto& c : chemins) {
    commande += L" " + citer(c);
    if (commande.size() <= COMMANDE_MAX) continue;
    const std::wstring depot = deposer(chemins);
    if (depot.empty()) return false;
    commande = debut + L" --envoi=" + depot;
    break;
  }
  STARTUPINFOW si{};
  si.cb = sizeof si;
  PROCESS_INFORMATION pi{};
  const std::wstring dossier = exe.substr(0, exe.find_last_of(L'\\'));
  if (!CreateProcessW(exe.c_str(), commande.data(), nullptr, nullptr, FALSE, 0, nullptr, dossier.c_str(), &si, &pi)) return false;
  // la fenêtre de Flitdrop a le droit de passer devant
  AllowSetForegroundWindow(pi.dwProcessId);
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  return true;
}

}  // namespace flitdrop
