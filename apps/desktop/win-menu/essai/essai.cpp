// Programme d'essai du menu de Windows 11 (voir essai.ps1), sans paquet :
//   essai menu <paquet | chemin de la DLL> <- | n° du sous-menu> <fichiers...>
//       titre, drapeaux, icône et sous-menu ; puis le clic (n° à partir de 0,
//       « direct » : la commande elle-même, « - » : pas de clic)
//   essai garder <secondes>       garde la commande du paquet en mémoire
//   essai partage <Flitdrop.exe> <fichiers...>   lit un partage et le lance
//   essai activer <AUMID>         lance le programme de partage du paquet
//   essai identite <pid>          identité de paquet d'un processus
//   essai classique <fichier>     contenu de « Afficher plus d'options »
#include "../partage.h"
#include <appmodel.h>
#include <shlwapi.h>
#include <shobjidl.h>
#include <wrl/client.h>
#include <cstdio>

using Microsoft::WRL::ComPtr;
static const CLSID MENU = {0xB7F3AA22, 0x06C6, 0x4D84, {0x9E, 0x50, 0x48, 0x0D, 0x60, 0x3D, 0xA6, 0x48}};

static void dire(const std::wstring& s) {
  const std::string u = flitdrop::versUtf8(s) + "\n";
  fwrite(u.data(), 1, u.size(), stdout);
  fflush(stdout);
}
static void verifier(HRESULT hr, const wchar_t* quoi) {
  if (SUCCEEDED(hr)) return;
  wchar_t t[32];
  swprintf_s(t, L" : 0x%08X", static_cast<unsigned>(hr));
  dire(std::wstring(L"ECHEC ") + quoi + t);
  ExitProcess(1);
}

static ComPtr<IExplorerCommand> commande(const std::wstring& source) {
  ComPtr<IExplorerCommand> c;
  if (source == L"paquet") {
    verifier(CoCreateInstance(MENU, nullptr, CLSCTX_LOCAL_SERVER, IID_PPV_ARGS(&c)), L"classe COM du paquet");
    return c;
  }
  HMODULE m = LoadLibraryW(source.c_str());
  verifier(m ? S_OK : HRESULT_FROM_WIN32(GetLastError()), L"DLL");
  const auto f = reinterpret_cast<HRESULT(STDAPICALLTYPE*)(REFCLSID, REFIID, void**)>(GetProcAddress(m, "DllGetClassObject"));
  ComPtr<IClassFactory> usine;
  verifier(f ? f(MENU, IID_PPV_ARGS(&usine)) : E_FAIL, L"DllGetClassObject");
  verifier(usine->CreateInstance(nullptr, IID_PPV_ARGS(&c)), L"CreateInstance");
  return c;
}

static ComPtr<IShellItemArray> selection(int n, wchar_t** fichiers) {
  std::vector<PIDLIST_ABSOLUTE> l;
  for (int i = 0; i < n; i++) {
    // « @liste » : un chemin par ligne (trop nombreux pour la commande)
    if (fichiers[i][0] == L'@') {
      FILE* f = nullptr;
      _wfopen_s(&f, fichiers[i] + 1, L"rb");
      std::string t;
      for (int c; f && (c = fgetc(f)) != EOF;) {
        if (c == '\r') continue;
        if (c != '\n') { t += static_cast<char>(c); continue; }
        PIDLIST_ABSOLUTE p = nullptr;
        verifier(SHParseDisplayName(flitdrop::depuisUtf8(t).c_str(), nullptr, &p, 0, nullptr), L"fichier de la liste");
        l.push_back(p);
        t.clear();
      }
      if (f) fclose(f);
      continue;
    }
    PIDLIST_ABSOLUTE p = nullptr;
    verifier(SHParseDisplayName(fichiers[i], nullptr, &p, 0, nullptr), fichiers[i]);
    l.push_back(p);
  }
  ComPtr<IShellItemArray> a;
  verifier(SHCreateShellItemArrayFromIDLists(static_cast<UINT>(l.size()), const_cast<LPCITEMIDLIST*>(l.data()), &a), L"sélection");
  return a;
}

static void montrer(const wchar_t* nom, IExplorerCommand* c, IShellItemArray* a) {
  PWSTR t = nullptr;
  verifier(c->GetTitle(a, &t), L"GetTitle");
  dire(std::wstring(nom) + L"=" + t);
  CoTaskMemFree(t);
}

static void menuClassique(HMENU m, int niveau, IContextMenu* cm) {
  for (int i = 0; i < GetMenuItemCount(m); i++) {
    wchar_t t[300] = L"";
    MENUITEMINFOW mi{};
    mi.cbSize = sizeof mi;
    mi.fMask = MIIM_STRING | MIIM_SUBMENU | MIIM_ID | MIIM_FTYPE;
    mi.dwTypeData = t;
    mi.cch = ARRAYSIZE(t);
    GetMenuItemInfoW(m, i, TRUE, &mi);
    if (mi.fType & MFT_SEPARATOR) continue;
    dire(std::wstring(niveau * 2, L' ') + L"- " + t);
    if (!mi.hSubMenu || niveau > 1) continue;
    // les sous-menus se remplissent à l'ouverture
    ComPtr<IContextMenu3> c3;
    LRESULT r = 0;
    if (wcsstr(t, L"Flitdrop") && SUCCEEDED(cm->QueryInterface(IID_PPV_ARGS(&c3)))) c3->HandleMenuMsg2(WM_INITMENUPOPUP, reinterpret_cast<WPARAM>(mi.hSubMenu), i, &r);
    if (wcsstr(t, L"Flitdrop")) menuClassique(mi.hSubMenu, niveau + 1, cm);
  }
}

int wmain(int n, wchar_t** a) {
  const std::wstring mode = n > 1 ? a[1] : L"";
  if (mode == L"partage" && n > 3) {
    winrt::init_apartment();
    using namespace winrt::Windows::ApplicationModel::DataTransfer;
    std::vector<winrt::Windows::Storage::IStorageItem> l;
    for (int i = 3; i < n; i++) l.push_back(winrt::Windows::Storage::StorageFile::GetFileFromPathAsync(a[i]).get());
    DataPackage d;
    d.SetStorageItems(l);
    const auto chemins = flitdrop::cheminsPartages(d.GetView());
    dire(L"chemins=" + std::to_wstring(chemins.size()));
    return flitdrop::lancer(a[2], L"", chemins) ? 0 : 1;
  }
  verifier(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED), L"CoInitializeEx");
  if (mode == L"menu" && n > 4) {
    auto c = commande(a[2]);
    auto sel = selection(n - 4, a + 4);
    montrer(L"titre", c.Get(), sel.Get());
    PWSTR icone = nullptr;
    verifier(c->GetIcon(sel.Get(), &icone), L"GetIcon");
    dire(std::wstring(L"icone=") + icone);
    EXPCMDFLAGS drapeaux = 0;
    verifier(c->GetFlags(&drapeaux), L"GetFlags");
    dire(L"drapeaux=" + std::to_wstring(drapeaux));
    EXPCMDSTATE etat = 0;
    verifier(c->GetState(sel.Get(), TRUE, &etat), L"GetState");
    dire(L"etat=" + std::to_wstring(etat));
    const std::wstring clic = a[3];
    ComPtr<IExplorerCommand> choisi = clic == L"direct" ? c : nullptr;
    if (drapeaux & ECF_HASSUBCOMMANDS) {
      ComPtr<IEnumExplorerCommand> e;
      verifier(c->EnumSubCommands(&e), L"EnumSubCommands");
      for (int i = 0;; i++) {
        ComPtr<IExplorerCommand> s;
        ULONG pris = 0;
        if (e->Next(1, &s, &pris) != S_OK || pris == 0) break;
        montrer(L"sous", s.Get(), sel.Get());
        if (clic == std::to_wstring(i)) choisi = s;
      }
    }
    if (clic == L"-") return 0;
    verifier(choisi ? S_OK : E_FAIL, L"ligne du sous-menu");
    verifier(choisi->Invoke(sel.Get(), nullptr), L"Invoke");
    dire(L"clic=ok");
    return 0;
  }
  if (mode == L"garder" && n > 2) {
    auto c = commande(L"paquet");
    dire(L"garde");
    Sleep(static_cast<DWORD>(_wtoi(a[2])) * 1000);
    return 0;
  }
  if (mode == L"activer" && n > 2) {
    ComPtr<IApplicationActivationManager> g;
    verifier(CoCreateInstance(CLSID_ApplicationActivationManager, nullptr, CLSCTX_LOCAL_SERVER, IID_PPV_ARGS(&g)), L"ApplicationActivationManager");
    DWORD pid = 0;
    verifier(g->ActivateApplication(a[2], nullptr, AO_NONE, &pid), L"ActivateApplication");
    dire(L"pid=" + std::to_wstring(pid));
    return 0;
  }
  if (mode == L"identite" && n > 2) {
    HANDLE p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, static_cast<DWORD>(_wtoi(a[2])));
    wchar_t nom[PACKAGE_FULL_NAME_MAX_LENGTH + 1];
    UINT32 t = ARRAYSIZE(nom);
    verifier(p ? S_OK : E_FAIL, L"processus");
    dire(std::wstring(L"identite=") + (GetPackageFullName(p, &t, nom) == ERROR_SUCCESS ? nom : L"aucune"));
    return 0;
  }
  if (mode == L"classique" && n > 2) {
    PIDLIST_ABSOLUTE p = nullptr;
    verifier(SHParseDisplayName(a[2], nullptr, &p, 0, nullptr), L"fichier");
    ComPtr<IShellItem> un;
    verifier(SHCreateItemFromIDList(p, IID_PPV_ARGS(&un)), L"élément");
    ComPtr<IContextMenu> cm;
    verifier(un->BindToHandler(nullptr, BHID_SFUIObject, IID_PPV_ARGS(&cm)), L"menu");
    HMENU m = CreatePopupMenu();
    verifier(cm->QueryContextMenu(m, 0, 1, 0x7FFF, CMF_NORMAL), L"QueryContextMenu");
    menuClassique(m, 0, cm.Get());
    return 0;
  }
  dire(L"mode inconnu");
  return 2;
}
