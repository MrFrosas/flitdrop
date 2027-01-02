// « Flitdrop » dans la feuille « Partager » de Windows. Windows lance ce petit
// programme avec les fichiers ; il donne leurs chemins à Flitdrop et s'arrête.
// Aucune fenêtre, aucune copie.
#include "partage.h"
#include <winrt/Windows.ApplicationModel.h>
#include <winrt/Windows.ApplicationModel.Activation.h>
#include <winrt/Windows.ApplicationModel.DataTransfer.ShareTarget.h>

using namespace winrt::Windows::ApplicationModel;
using namespace winrt::Windows::ApplicationModel::Activation;

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
  try {
    const std::wstring exe = flitdrop::exeFlitdrop(nullptr);
    try {
      winrt::init_apartment();
      const auto args = AppInstance::GetActivatedEventArgs();
      if (args && args.Kind() == ActivationKind::ShareTarget) {
        const auto op = args.as<ShareTargetActivatedEventArgs>().ShareOperation();
        const auto chemins = flitdrop::cheminsPartages(op.Data());
        if (!chemins.empty() && flitdrop::lancer(exe, L"", chemins)) op.ReportCompleted();
        else op.ReportError(L"Flitdrop");
        return 0;
      }
    } catch (...) {
      // partage illisible : Flitdrop s'ouvre, on peut y déposer les fichiers
    }
    flitdrop::lancer(exe, L"", {});
  } catch (...) {
    return 1;
  }
  return 0;
}
