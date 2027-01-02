// « Flitdrop » au premier niveau du clic droit de Windows 11. Windows charge
// cette DLL dans un processus à part (dllhost), déclaré par AppxManifest.xml.
//
// Un seul appareil (ou aucun) : une commande directe. Plusieurs : un sous-menu.
// Rien d'autre qu'une petite lecture de fichier, et aucune exception ne sort.
#include "commun.h"
#include <shlwapi.h>
#include <shobjidl.h>
#include <wrl/module.h>
#include <wrl/implements.h>
#include <wrl/client.h>

using namespace Microsoft::WRL;
using namespace flitdrop;

static HMODULE g_module = nullptr;

template <class F>
static HRESULT garder(F f) noexcept {
  try {
    return f();
  } catch (...) {
    return E_FAIL;
  }
}

static HRESULT envoyer(const std::wstring& id, IShellItemArray* choix) {
  if (!choix) return E_INVALIDARG;
  DWORD n = 0;
  HRESULT hr = choix->GetCount(&n);
  if (FAILED(hr)) return hr;
  std::vector<std::wstring> chemins;
  for (DWORD i = 0; i < n && chemins.size() < FICHIERS_MAX; i++) {
    ComPtr<IShellItem> un;
    PWSTR p = nullptr;
    // un élément sans vrai fichier (bibliothèque, téléphone branché) est sauté
    if (SUCCEEDED(choix->GetItemAt(i, &un)) && SUCCEEDED(un->GetDisplayName(SIGDN_FILESYSPATH, &p))) chemins.emplace_back(p);
    CoTaskMemFree(p);
  }
  if (chemins.empty()) return E_INVALIDARG;
  return lancer(exeFlitdrop(g_module), id, std::move(chemins)) ? S_OK : E_FAIL;
}

// ce que toutes les commandes ont en commun
class Commande : public RuntimeClass<RuntimeClassFlags<ClassicCom>, IExplorerCommand> {
 public:
  IFACEMETHODIMP GetIcon(IShellItemArray*, LPWSTR* r) override {
    *r = nullptr;
    return E_NOTIMPL;
  }
  IFACEMETHODIMP GetToolTip(IShellItemArray*, LPWSTR* r) override {
    *r = nullptr;
    return E_NOTIMPL;
  }
  IFACEMETHODIMP GetCanonicalName(GUID* r) override {
    *r = GUID_NULL;
    return S_OK;
  }
  IFACEMETHODIMP GetState(IShellItemArray*, BOOL, EXPCMDSTATE* r) override {
    *r = ECS_ENABLED;
    return S_OK;
  }
  IFACEMETHODIMP GetFlags(EXPCMDFLAGS* r) override {
    *r = ECF_DEFAULT;
    return S_OK;
  }
  IFACEMETHODIMP EnumSubCommands(IEnumExplorerCommand** r) override {
    *r = nullptr;
    return E_NOTIMPL;
  }
};

class UnAppareil : public Commande {
 public:
  explicit UnAppareil(Appareil a) : a_(std::move(a)) {}
  IFACEMETHODIMP GetTitle(IShellItemArray*, LPWSTR* r) override { return SHStrDupW(a_.texte.c_str(), r); }
  IFACEMETHODIMP Invoke(IShellItemArray* choix, IBindCtx*) override {
    return garder([&] { return envoyer(a_.id, choix); });
  }

 private:
  Appareil a_;
};

class SousMenu : public RuntimeClass<RuntimeClassFlags<ClassicCom>, IEnumExplorerCommand> {
 public:
  explicit SousMenu(std::vector<Appareil> l, size_t i = 0) : l_(std::move(l)), i_(i) {}
  IFACEMETHODIMP Next(ULONG n, IExplorerCommand** r, ULONG* pris) override {
    return garder([&] {
      ULONG k = 0;
      for (; k < n && i_ < l_.size(); k++, i_++) {
        auto c = Make<UnAppareil>(l_[i_]);
        if (!c) break;
        r[k] = c.Detach();
      }
      if (pris) *pris = k;
      for (ULONG j = k; j < n; j++) r[j] = nullptr;
      return k == n ? S_OK : S_FALSE;
    });
  }
  IFACEMETHODIMP Skip(ULONG n) override {
    i_ = i_ + n < l_.size() ? i_ + n : l_.size();
    return S_OK;
  }
  IFACEMETHODIMP Reset() override {
    i_ = 0;
    return S_OK;
  }
  IFACEMETHODIMP Clone(IEnumExplorerCommand** r) override {
    return garder([&] { return Make<SousMenu>(l_, i_).CopyTo(r); });
  }

 private:
  std::vector<Appareil> l_;
  size_t i_;
};

class __declspec(uuid("B7F3AA22-06C6-4D84-9E50-480D603DA648")) MenuFlitdrop : public Commande {
 public:
  IFACEMETHODIMP GetTitle(IShellItemArray*, LPWSTR* r) override {
    return garder([&] {
      lire();
      return SHStrDupW((l_.appareils.size() == 1 ? l_.appareils[0].texte : l_.titre).c_str(), r);
    });
  }
  IFACEMETHODIMP GetIcon(IShellItemArray*, LPWSTR* r) override {
    return garder([&] { return SHStrDupW((exeFlitdrop(g_module) + L",0").c_str(), r); });
  }
  IFACEMETHODIMP GetFlags(EXPCMDFLAGS* r) override {
    return garder([&] {
      lire();
      *r = l_.appareils.size() > 1 ? ECF_HASSUBCOMMANDS : ECF_DEFAULT;
      return S_OK;
    });
  }
  IFACEMETHODIMP EnumSubCommands(IEnumExplorerCommand** r) override {
    *r = nullptr;
    return garder([&]() -> HRESULT {
      lire();
      if (l_.appareils.size() < 2) return E_NOTIMPL;
      return Make<SousMenu>(l_.appareils).CopyTo(r);
    });
  }
  // la liste n'est pas relue ici : les fichiers partent vers l'appareil dont
  // le nom était affiché, même si la liste vient de changer
  IFACEMETHODIMP Invoke(IShellItemArray* choix, IBindCtx*) override {
    return garder([&] {
      if (!lue_) lire();
      return envoyer(l_.appareils.size() == 1 ? l_.appareils[0].id : AUCUN, choix);
    });
  }

 private:
  void lire() {
    l_ = lireListe();
    lue_ = true;
  }
  Liste l_;
  bool lue_ = false;
};
CoCreatableClass(MenuFlitdrop);

BOOL APIENTRY DllMain(HMODULE m, DWORD raison, LPVOID) {
  if (raison == DLL_PROCESS_ATTACH) {
    g_module = m;
    DisableThreadLibraryCalls(m);
  }
  return TRUE;
}
STDAPI DllGetClassObject(REFCLSID c, REFIID i, void** r) { return Module<InProc>::GetModule().GetClassObject(c, i, r); }
STDAPI DllCanUnloadNow() { return Module<InProc>::GetModule().Terminate() ? S_OK : S_FALSE; }
