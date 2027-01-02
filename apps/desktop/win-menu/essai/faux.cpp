// Faux Flitdrop.exe des essais : écrit ce qu'il a reçu dans « recu » à côté de
// lui. Première ligne : son identité de paquet (le vrai Flitdrop ne doit pas
// en avoir), puis un argument par ligne.
#include "../commun.h"
#include <appmodel.h>
#include <shellapi.h>

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
  wchar_t nom[PACKAGE_FULL_NAME_MAX_LENGTH + 1];
  UINT32 n = ARRAYSIZE(nom);
  std::wstring texte = GetCurrentPackageFullName(&n, nom) == ERROR_SUCCESS ? nom : L"aucune";
  int nb = 0;
  LPWSTR* a = CommandLineToArgvW(GetCommandLineW(), &nb);
  for (int i = 1; i < nb; i++) texte += std::wstring(L"\n") + a[i];
  std::wstring dossier(32768, L'\0');
  dossier.resize(GetModuleFileNameW(nullptr, dossier.data(), 32768));
  dossier.resize(dossier.find_last_of(L'\\'));
  dossier += L"\\recu";
  CreateDirectoryW(dossier.c_str(), nullptr);
  const std::wstring fichier = dossier + L"\\" + std::to_wstring(GetCurrentProcessId()) + L".txt";
  HANDLE f = CreateFileW((fichier + L".tmp").c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, 0, nullptr);
  const std::string u = flitdrop::versUtf8(texte);
  DWORD ecrit = 0;
  WriteFile(f, u.data(), static_cast<DWORD>(u.size()), &ecrit, nullptr);
  CloseHandle(f);
  MoveFileExW((fichier + L".tmp").c_str(), fichier.c_str(), MOVEFILE_REPLACE_EXISTING);
  return 0;
}
