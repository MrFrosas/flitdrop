// Fichiers d'un partage Windows : leurs chemins sur le disque.
#pragma once
#include "commun.h"
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.ApplicationModel.DataTransfer.h>
#include <winrt/Windows.Storage.h>

namespace flitdrop {

inline std::vector<std::wstring> cheminsPartages(const winrt::Windows::ApplicationModel::DataTransfer::DataPackageView& data) {
  using namespace winrt::Windows::ApplicationModel::DataTransfer;
  std::vector<std::wstring> r;
  if (!data.Contains(StandardDataFormats::StorageItems())) return r;
  for (const auto& un : data.GetStorageItemsAsync().get()) {
    // un fichier sans chemin n'existe que dans l'app qui partage : sauté
    if (!un.Path().empty()) r.emplace_back(un.Path());
  }
  return r;
}

}  // namespace flitdrop
