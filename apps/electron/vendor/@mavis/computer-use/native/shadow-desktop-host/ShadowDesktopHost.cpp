// ShadowDesktopHost: hosts an RDP child session (mstscax, ConnectToChildSession) so that
// Computer Use can drive applications without touching the user's interactive desktop.
//
// The host is a GUI-subsystem process without a console. It is controlled through one
// named pipe that only the launching process (--parent-pid) of the same user may open.
// Protocol: UTF-8 lines, fields separated by TAB.
//   request : <id> TAB <command> [TAB <arg>]...
//   response: <id> TAB ok [TAB key=value]...   |   <id> TAB err TAB <code> TAB <message>
//   event   : 0 TAB event TAB state TAB connected=<n> TAB child=<n> TAB reason=<n>
//   event   : 0 TAB event TAB released   (the user closed the takeover window)
// Commands: hello, status, connect, disconnect, takeover, release, launch, session-of,
//           frame, logoff, quit. launch answers err session_not_ready while the child session
//           logon is still in progress, or when the task instance it started vanished without
//           running (the scheduler dropped it); callers retry.
//   frame TAB <maxEdge> : JPEG of the child desktop scaled to fit maxEdge; answers
//           mime=image/jpeg width=<n> height=<n> takeover=<0|1> data=<base64>. It first reads
//           the top-level host window (then the control) through PrintWindow while rejecting
//           unpainted all-black/all-white surfaces, and when offscreen redirection produces
//           only a blank background (e.g. Windows 10), falls back to a same-user private pipe
//           served inside the child session via direct desktop BitBlt.
//
// launch does not start the executable directly: the scheduled task runs this host again in
// the child session as `--spawn-hidden <exe> [args]...`. That GUI-subsystem trampoline starts
// the (console) executable with CREATE_NO_WINDOW, so no console window covers the child
// desktop, then for kSpawnWatchMs closes the error boxes that the shell (sihost.exe) raises at
// child session logon for its own components that cannot start there (CrossDeviceResume, and
// the %WINDIR%\SystemApps components such as AIXHost and ClickToDo).
// For diagnostics, kLaunchCheckMs after a launch (and at teardown) the host logs a "launch check"
// line: the task state and the trampoline and target processes found in the child session.
//
// While running, HKCU\Software\Microsoft\Terminal Server Client\RemoteDesktop_SuppressWhenMinimized
// is set to 2: without it mstscax stops rendering the child session while the host window is
// not visible to the user (for example on the lock screen), and screenshots/foreground input
// fail. HKCU belongs to the Windows user, not the profile, so the previous value is backed up
// once per user under %LOCALAPPDATA%\MiniMax\ShadowDesktop and restored on exit; a backup left
// by a crash is restored by the next start of any profile's host or by --restore-registry.
// While a new child session logs on, the user's HKCU Run entries are marked disabled under
// StartupApproved\Run the same way, so the child does not start the user's startup programs;
// the switches are restored a few minutes later, once Explorer in the child is past them.
//
// When the parent exits or closes the pipe without quit, the host logs the child session off
// before exiting, so a crashed parent leaves no disconnected child session behind.
#define WIN32_LEAN_AND_MEAN
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#include <ole2.h>
#include <olectl.h>
#include <oaidl.h>
#include <ocidl.h>
#include <shellapi.h>
#include <shlobj.h>
#include <wtsapi32.h>
#include <dwmapi.h>
#include <sddl.h>
#include <taskschd.h>
#include <wincodec.h>
#include <wintrust.h>
#include <softpub.h>
#include <tlhelp32.h>
#include <wincred.h>
#include <lm.h>
#include <wrl/client.h>
#include <errno.h>
#include <set>
#include <stddef.h>
#include <stdio.h>
#include <string>
#include <vector>

namespace {

constexpr int kProtocolVersion = 2;
constexpr UINT WM_APP_REQUEST = WM_APP + 1;  // lParam: std::string* (owned by receiver)
constexpr UINT WM_APP_QUIT = WM_APP + 2;     // wParam: reason code; lParam 1: the parent is gone
constexpr UINT_PTR kPollTimer = 1;
constexpr UINT_PTR kLaunchCheckTimer = 2;  // one-shot, see RunLaunchChecks
constexpr DWORD kQuitDisconnectWaitMs = 5000;
constexpr DWORD kWatchdogMs = 8000;
constexpr DWORD kSpawnWatchMs = 60000;
constexpr DWORD kMaxDriverLogBytes = 512 * 1024;
// A trampoline logs within about a second; the caller gives up on the driver after 15 s.
constexpr DWORD kLaunchCheckMs = 5000;
// WTSLogoffSession is asynchronous; a new host waits this long for its own ending child to go.
constexpr DWORD kLogoffSettleMs = 5000;
constexpr DWORD kFramePipeConnectMs = 150;
constexpr DWORD kFramePipeIoMs = 1500;
constexpr DWORD kFrameServerRetryMs = 1500;
const wchar_t kFramePipePrefix[] = L"\\\\.\\pipe\\minimax-shadow-frame-";
const wchar_t kFrameMutexPrefix[] = L"Local\\MiniMaxShadowFrame-";

const CLSID CLSID_MsRdpClient = {0xa0c63c30, 0xf08d, 0x4ab4, {0x90, 0x7c, 0x34, 0x90, 0x5d, 0x77, 0x0c, 0x7d}};
const IID IID_IMsRdpExtendedSettings = {0x302D8188, 0x0052, 0x4807, {0x80, 0x6A, 0x36, 0x2B, 0x62, 0x8F, 0x9A, 0xC5}};
const IID IID_IMsRdpClientNonScriptable5 = {0x4f6996d5, 0xd7b1, 0x412c, {0xb0, 0xff, 0x06, 0x37, 0x18, 0x56, 0x69, 0x07}};
struct IMsRdpExtendedSettings : IUnknown {
  virtual HRESULT STDMETHODCALLTYPE put_Property(BSTR name, VARIANT* value) = 0;
  virtual HRESULT STDMETHODCALLTYPE get_Property(BSTR name, VARIANT* value) = 0;
};
static_assert(sizeof(void*) == 8, "ShadowDesktopHost targets 64-bit Windows only");
// IMsRdpClientNonScriptable5 vtable in mstscax.dll: IUnknown (3) + IMsTscNonScriptable (10, slot 12
// is ResetPassword) + IMsRdpClientNonScriptable..4 (2 + 2 + 20 + 16) + 10 preceding methods = 63.
struct IMsRdpClientNonScriptable5Vtbl {
  HRESULT(STDMETHODCALLTYPE* QueryInterface)(void* self, REFIID riid, void** object);
  ULONG(STDMETHODCALLTYPE* AddRef)(void* self);
  ULONG(STDMETHODCALLTYPE* Release)(void* self);
  void* slots_3_11[9];
  HRESULT(STDMETHODCALLTYPE* ResetPassword)(void* self);
  void* slots_13_62[50];
  HRESULT(STDMETHODCALLTYPE* put_AllowPromptingForCredentials)(void* self, VARIANT_BOOL allow);
  HRESULT(STDMETHODCALLTYPE* get_AllowPromptingForCredentials)(void* self, VARIANT_BOOL* allow);
};
static_assert(offsetof(IMsRdpClientNonScriptable5Vtbl, ResetPassword) == 96, "ResetPassword vtable offset");
static_assert(offsetof(IMsRdpClientNonScriptable5Vtbl, put_AllowPromptingForCredentials) == 504,
              "put_AllowPromptingForCredentials vtable offset");
static_assert(offsetof(IMsRdpClientNonScriptable5Vtbl, get_AllowPromptingForCredentials) == 512,
              "get_AllowPromptingForCredentials vtable offset");

const wchar_t kRdpClientKey[] = L"Software\\Microsoft\\Terminal Server Client";
const wchar_t kSuppressValue[] = L"RemoteDesktop_SuppressWhenMinimized";
const wchar_t kBackupFile[] = L"suppress-when-minimized.backup";
// Names the stateDir whose host set the value to 2, so a 2 without it is the user's own setting.
const wchar_t kOwnerKey[] = L"Software\\MiniMax\\ShadowDesktop";
const wchar_t kOwnerValue[] = L"SuppressOwner";
// When this user's own "turn on" enabled child sessions, in the session's WTS clock (Preflight).
const wchar_t kEnabledAtValue[] = L"ChildSessionsEnabledAt";
const wchar_t kTsKey[] = L"SYSTEM\\CurrentControlSet\\Control\\Terminal Server";
const wchar_t kTsPolicyKey[] = L"SOFTWARE\\Policies\\Microsoft\\Windows NT\\Terminal Services";
const wchar_t kRdpTcpKey[] = L"SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations\\RDP-Tcp";
const wchar_t kDenyValue[] = L"fDenyTSConnections";
const wchar_t kUserAuthValue[] = L"UserAuthentication";
const wchar_t kPromptForPasswordValue[] = L"fPromptForPassword";
const wchar_t kPasswordLessKey[] = L"SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\PasswordLess\\Device";
const wchar_t kPasswordLessBuildValue[] = L"DevicePasswordLessBuildVersion";
const wchar_t kEnablePasswordlessValue[] = L"EnablePasswordlessExperience";
const wchar_t kChildFile[] = L"child-session";
const wchar_t kCredTargetPrefix[] = L"MiniMax/ShadowDesktop";
// Window title and launch-task name. Desktop passes the title of its UI language; every title
// starts with kTitlePrefix so any host can recognize launch tasks left by another language.
const wchar_t kTitlePrefix[] = L"MiniMax Code - ";
const wchar_t kDefaultTitle[] = L"MiniMax Code - Background Desktop";

struct Options {
  std::wstring pipe, log, driverLog, stateDir;
  std::wstring title = kDefaultTitle;
  std::wstring credTarget = kCredTargetPrefix;
  DWORD parentPid = 0;
  long width = 1280, height = 800;
  bool restoreRegistryOnly = false;
};

Options g_opt;
HWND g_wnd = nullptr, g_ax = nullptr;
IDispatch* g_rdp = nullptr;
IOleObject* g_ole = nullptr;
IOleInPlaceObject* g_ipo = nullptr;
RECT g_home{};
bool g_takeover = false;
bool g_quitting = false;
DWORD g_quitAt = 0;
int g_exitCode = 0;
long g_lastConnected = -2;
ULONG g_lastChild = 0;
std::string g_lastAuthState;
std::string g_authState;
std::set<DWORD> g_credBrokerBefore;
DWORD g_ownSession = 0;
bool g_hasOwnSession = false;
bool g_usedSavedCreds = false;
FILETIME g_usedCredWritten{};
ULONG64 g_usedCredDigest = 0;
ULONG64 g_credSalt = 0;
bool g_sawConnecting = false;
int g_credBrokerTicks = 0;
ULONG g_recordedChild = 0;
ULONG64 g_recordedLogon = 0;
bool g_loggingOff = false;
// Set when this host connects while no child session exists: the child that then appears is its own.
bool g_mayRecord = false;

HANDLE g_pipe = INVALID_HANDLE_VALUE;
CRITICAL_SECTION g_writeLock;
HANDLE g_writeEvent = nullptr;
HANDLE g_framePipe = INVALID_HANDLE_VALUE;
HANDLE g_framePipeEvent = nullptr;
ULONG g_framePipeChild = 0;
ULONG g_frameServerChild = 0;
DWORD g_frameServerAt = 0;
const char* g_lastFrameSource = nullptr;

// ---------- utilities ----------

std::wstring Widen(const std::string& s) {
  if (s.empty()) return {};
  int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s.data(), (int)s.size(), nullptr, 0);
  if (n <= 0) return {};
  std::wstring w(n, L'\0');
  MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s.data(), (int)s.size(), w.data(), n);
  return w;
}

std::string Narrow(const std::wstring& w) {
  if (w.empty()) return {};
  int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), nullptr, 0, nullptr, nullptr);
  std::string s(n, '\0');
  WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), s.data(), n, nullptr, nullptr);
  return s;
}

void Log(const char* fmt, ...) {
  if (g_opt.log.empty()) return;
  char body[1024];
  va_list args;
  va_start(args, fmt);
  vsnprintf(body, sizeof body, fmt, args);
  va_end(args);
  // _wfopen_s opens the file unshared and the trampoline (another process) appends to the same
  // log: on a collision wait up to 100 ms instead of dropping the line.
  FILE* f = nullptr;
  errno_t err = 0;
  for (DWORD start = GetTickCount(); (err = _wfopen_s(&f, g_opt.log.c_str(), L"ab")) == EACCES && GetTickCount() - start < 100;)
    Sleep(5);
  if (err || !f) return;
  SYSTEMTIME t;
  GetLocalTime(&t);
  fprintf(f, "%04d-%02d-%02d %02d:%02d:%02d.%03d [%lu] %s\r\n", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute,
          t.wSecond, t.wMilliseconds, GetCurrentProcessId(), body);
  fclose(f);
}

std::vector<std::string> Split(const std::string& line) {
  std::vector<std::string> out;
  size_t start = 0;
  for (;;) {
    size_t tab = line.find('\t', start);
    out.push_back(line.substr(start, tab == std::string::npos ? std::string::npos : tab - start));
    if (tab == std::string::npos) return out;
    start = tab + 1;
  }
}

std::string Hex(HRESULT hr) {
  char b[16];
  sprintf_s(b, "0x%08X", (unsigned)hr);
  return b;
}

// ---------- registry (plan A) ----------

// Shared by every profile of this Windows user, like the HKCU value it backs up. The host mutex
// already keeps two hosts of one logon session from running at once.
std::wstring BackupDir() {
  static std::wstring dir;
  if (!dir.empty()) return dir;
  PWSTR local = nullptr;
  if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_LocalAppData, KF_FLAG_CREATE, nullptr, &local)) && local) {
    dir = std::wstring(local) + L"\\MiniMax";
    CreateDirectoryW(dir.c_str(), nullptr);
    dir += L"\\ShadowDesktop";
    CreateDirectoryW(dir.c_str(), nullptr);
  }
  CoTaskMemFree(local);
  if (dir.empty()) dir = g_opt.stateDir;
  return dir;
}

std::wstring BackupPath() { return BackupDir() + L"\\" + kBackupFile; }

bool ReadBackupAt(const std::wstring& path, bool* existed, DWORD* value) {
  FILE* f = nullptr;
  if (_wfopen_s(&f, path.c_str(), L"rb") || !f) return false;
  char b[64] = {};
  fread(b, 1, sizeof b - 1, f);
  fclose(f);
  unsigned v = 0;
  if (!strncmp(b, "absent", 6)) { *existed = false; *value = 0; return true; }
  if (sscanf_s(b, "dword %u", &v) == 1) { *existed = true; *value = v; return true; }
  return false;
}

bool ReadBackup(bool* existed, DWORD* value) { return ReadBackupAt(BackupPath(), existed, value); }

bool WriteBackup(bool existed, DWORD value) {
  std::wstring tmp = BackupPath() + L".tmp";
  FILE* f = nullptr;
  if (_wfopen_s(&f, tmp.c_str(), L"wb") || !f) return false;
  if (existed) fprintf(f, "dword %lu\n", value); else fputs("absent\n", f);
  bool ok = fflush(f) == 0;
  fclose(f);
  return ok && MoveFileExW(tmp.c_str(), BackupPath().c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH);
}

bool ReadSuppress(bool* existed, DWORD* value) {
  DWORD size = sizeof *value;
  LSTATUS st = RegGetValueW(HKEY_CURRENT_USER, kRdpClientKey, kSuppressValue, RRF_RT_REG_DWORD, nullptr, value, &size);
  if (st == ERROR_FILE_NOT_FOUND) { *existed = false; *value = 0; return true; }
  if (st != ERROR_SUCCESS) return false;
  *existed = true;
  return true;
}

bool WriteSuppress(bool exists, DWORD value) {
  if (!exists) {
    LSTATUS st = RegDeleteKeyValueW(HKEY_CURRENT_USER, kRdpClientKey, kSuppressValue);
    return st == ERROR_SUCCESS || st == ERROR_FILE_NOT_FOUND;
  }
  return RegSetKeyValueW(HKEY_CURRENT_USER, kRdpClientKey, kSuppressValue, REG_DWORD, &value, sizeof value) == ERROR_SUCCESS;
}

std::wstring SuppressOwner() {
  wchar_t owner[MAX_PATH * 2] = {};
  DWORD size = sizeof owner;
  if (RegGetValueW(HKEY_CURRENT_USER, kOwnerKey, kOwnerValue, RRF_RT_REG_SZ, nullptr, owner, &size) != ERROR_SUCCESS) return {};
  return owner;
}

bool OwnsSuppress() {
  std::wstring owner = SuppressOwner();
  return !owner.empty() && !_wcsicmp(owner.c_str(), BackupDir().c_str());
}

bool WriteSuppressOwner(bool own) {
  if (!own) {
    LSTATUS st = RegDeleteKeyValueW(HKEY_CURRENT_USER, kOwnerKey, kOwnerValue);
    return st == ERROR_SUCCESS || st == ERROR_FILE_NOT_FOUND;
  }
  std::wstring dir = BackupDir();
  return RegSetKeyValueW(HKEY_CURRENT_USER, kOwnerKey, kOwnerValue, REG_SZ, dir.c_str(),
                         (DWORD)((dir.size() + 1) * sizeof(wchar_t))) == ERROR_SUCCESS;
}

// Restores the value recorded by a previous run. Returns false only when a backup exists but
// could not be applied (the backup is then kept for the next attempt).
bool RestoreSuppress() {
  bool existed = false;
  DWORD value = 0;
  if (GetFileAttributesW(BackupPath().c_str()) == INVALID_FILE_ATTRIBUTES) {
    if (OwnsSuppress()) WriteSuppressOwner(false);
    return true;
  }
  if (!ReadBackup(&existed, &value)) {
    Log("registry backup unreadable; keeping it");
    return false;
  }
  if (!WriteSuppress(existed, value)) {
    Log("registry restore failed");
    return false;
  }
  DeleteFileW(BackupPath().c_str());
  if (OwnsSuppress()) WriteSuppressOwner(false);
  Log("registry restored existed=%d value=%lu", existed, value);
  return true;
}

bool ApplySuppress() {
  if (!RestoreSuppress()) return false;
  bool existed = false;
  DWORD value = 0;
  if (!ReadSuppress(&existed, &value)) return false;
  // A crashed host's backup in BackupDir() was restored above. A 2 still carrying an owner mark
  // names an older host build that kept its backup per profile: take that backed-up original
  // (absent when unreadable) so the later restore does not pin 2. A 2 without the mark is the
  // user's own.
  if (existed && value == 2) {
    std::wstring owner = SuppressOwner();
    if (!owner.empty()) {
      bool ownerExisted = false;
      DWORD ownerValue = 0;
      bool read = ReadBackupAt(owner + L"\\" + kBackupFile, &ownerExisted, &ownerValue);
      existed = read && ownerExisted;
      value = existed ? ownerValue : 0;
      Log("registry 2 left by another host read=%d; recording existed=%d value=%lu", read ? 1 : 0, existed, value);
    }
  }
  if (!WriteBackup(existed, value)) return false;
  if (!WriteSuppressOwner(true) || !WriteSuppress(true, 2)) {
    WriteSuppressOwner(false);
    DeleteFileW(BackupPath().c_str());
    return false;
  }
  Log("registry applied previous existed=%d value=%lu", existed, value);
  return true;
}

// ---------- registry: startup items ----------

// The child session logs the user on again, so Explorer there would start every HKCU Run entry
// (chat apps, updaters, sign-in pop-ups) and the agent would take their windows for the user's.
// While a new child session logs on, each of those entries is marked disabled under
// StartupApproved\Run, the per-user switch Task Manager's Startup apps page writes (the Explorer
// policies that skip the whole list are not writable without administrator rights). The previous
// values are backed up next to the other backup and restored once Explorer in the child is past
// its startup items; a crash leaves the backup for the next start or --restore-registry.
// Explorer staggers the entries over a couple of minutes and reads each switch only when it
// starts that entry (measured: the last one about 2 minutes after logon), while the SessionInfo
// keys below appear within seconds, so they only mark the start of the startup items.
const wchar_t kRunKey[] = L"Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const wchar_t kApprovedKey[] = L"Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run";
const wchar_t kStartupBackupFile[] = L"startup-approved.backup";
// Keeps the switches off at least this long after disabling them, past Explorer's staggered starts.
constexpr DWORD kStartupMinMs = 180000;
// Restores the switches even if Explorer in the child never reports its startup items.
constexpr DWORD kStartupMaxMs = 240000;
bool g_startupApplied = false;
DWORD g_startupAt = 0;
FILETIME g_startupTime{};

struct ApprovedEntry {
  std::wstring name;
  bool existed = false;
  std::vector<BYTE> data;
};

std::wstring StartupBackupPath() { return BackupDir() + L"\\" + kStartupBackupFile; }

std::string ToHex(const BYTE* p, size_t n) {
  static const char digits[] = "0123456789abcdef";
  std::string out;
  for (size_t i = 0; i < n; i++) { out.push_back(digits[p[i] >> 4]); out.push_back(digits[p[i] & 15]); }
  return out;
}

bool FromHex(const std::string& s, std::vector<BYTE>* out) {
  if (s.size() % 2) return false;
  out->clear();
  for (size_t i = 0; i < s.size(); i += 2) {
    unsigned v = 0;
    if (sscanf_s(s.substr(i, 2).c_str(), "%2x", &v) != 1) return false;
    out->push_back((BYTE)v);
  }
  return true;
}

bool UserKeyExists(const std::wstring& path, FILETIME* written = nullptr) {
  HKEY key = nullptr;
  if (RegOpenKeyExW(HKEY_CURRENT_USER, path.c_str(), 0, KEY_READ, &key) != ERROR_SUCCESS) return false;
  if (written) RegQueryInfoKeyW(key, nullptr, nullptr, nullptr, nullptr, nullptr, nullptr, nullptr, nullptr, nullptr, nullptr, written);
  RegCloseKey(key);
  return true;
}

// Removes the key this host created, but only while nothing else lives in it.
void DeleteUserKeyIfEmpty(const wchar_t* path) {
  HKEY key = nullptr;
  if (RegOpenKeyExW(HKEY_CURRENT_USER, path, 0, KEY_READ, &key) != ERROR_SUCCESS) return;
  DWORD subkeys = 1, values = 1;
  LSTATUS st = RegQueryInfoKeyW(key, nullptr, nullptr, nullptr, &subkeys, nullptr, nullptr, &values, nullptr, nullptr, nullptr, nullptr);
  RegCloseKey(key);
  if (st == ERROR_SUCCESS && !subkeys && !values) RegDeleteKeyW(HKEY_CURRENT_USER, path);
}

std::vector<std::wstring> RunEntryNames() {
  std::vector<std::wstring> names;
  HKEY key = nullptr;
  if (RegOpenKeyExW(HKEY_CURRENT_USER, kRunKey, 0, KEY_READ, &key) != ERROR_SUCCESS) return names;
  for (DWORD i = 0;; i++) {
    wchar_t name[16384];
    DWORD size = (DWORD)(sizeof name / sizeof name[0]);
    LSTATUS st = RegEnumValueW(key, i, name, &size, nullptr, nullptr, nullptr, nullptr);
    if (st == ERROR_NO_MORE_ITEMS) break;
    if (st == ERROR_SUCCESS && size) names.emplace_back(name, size);
  }
  RegCloseKey(key);
  return names;
}

// false: the value exists but is not a readable REG_BINARY, so it is left alone.
bool ReadApproved(const std::wstring& name, bool* existed, std::vector<BYTE>* data) {
  DWORD size = 0;
  LSTATUS st = RegGetValueW(HKEY_CURRENT_USER, kApprovedKey, name.c_str(), RRF_RT_REG_BINARY, nullptr, nullptr, &size);
  if (st == ERROR_FILE_NOT_FOUND) { *existed = false; data->clear(); return true; }
  if (st != ERROR_SUCCESS) return false;
  data->resize(size);
  st = RegGetValueW(HKEY_CURRENT_USER, kApprovedKey, name.c_str(), RRF_RT_REG_BINARY, nullptr, data->data(), &size);
  if (st != ERROR_SUCCESS) return false;
  data->resize(size);
  *existed = true;
  return true;
}

bool WriteApproved(const std::wstring& name, bool exists, const std::vector<BYTE>& data) {
  if (!exists) {
    LSTATUS st = RegDeleteKeyValueW(HKEY_CURRENT_USER, kApprovedKey, name.c_str());
    return st == ERROR_SUCCESS || st == ERROR_FILE_NOT_FOUND;
  }
  return RegSetKeyValueW(HKEY_CURRENT_USER, kApprovedKey, name.c_str(), REG_BINARY, data.data(), (DWORD)data.size()) == ERROR_SUCCESS;
}

// Format: "key <0|1>", then one line per changed entry: "<utf-8 name hex> <data hex | ->".
bool WriteStartupBackup(bool keyExisted, const std::vector<ApprovedEntry>& entries) {
  std::wstring path = StartupBackupPath();
  std::wstring tmp = path + L".tmp";
  FILE* f = nullptr;
  if (_wfopen_s(&f, tmp.c_str(), L"wb") || !f) return false;
  fprintf(f, "key %d\n", keyExisted ? 1 : 0);
  for (const ApprovedEntry& e : entries) {
    std::string name = Narrow(e.name);
    fprintf(f, "%s %s\n", ToHex((const BYTE*)name.data(), name.size()).c_str(),
            e.existed ? ToHex(e.data.data(), e.data.size()).c_str() : "-");
  }
  bool ok = fflush(f) == 0;
  fclose(f);
  return ok && MoveFileExW(tmp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH);
}

bool ReadStartupBackup(bool* keyExisted, std::vector<ApprovedEntry>* entries) {
  FILE* f = nullptr;
  if (_wfopen_s(&f, StartupBackupPath().c_str(), L"rb") || !f) return false;
  std::string text;
  char chunk[4096];
  size_t n;
  while ((n = fread(chunk, 1, sizeof chunk, f)) > 0) text.append(chunk, n);
  fclose(f);
  size_t pos = 0;
  bool first = true;
  while (pos < text.size()) {
    size_t end = text.find('\n', pos);
    std::string line = text.substr(pos, end == std::string::npos ? std::string::npos : end - pos);
    pos = end == std::string::npos ? text.size() : end + 1;
    if (!line.empty() && line.back() == '\r') line.pop_back();
    if (line.empty()) continue;
    if (first) {
      if (line != "key 0" && line != "key 1") return false;
      *keyExisted = line == "key 1";
      first = false;
      continue;
    }
    size_t space = line.find(' ');
    std::vector<BYTE> name;
    if (space == std::string::npos || !FromHex(line.substr(0, space), &name) || name.empty()) return false;
    ApprovedEntry e;
    e.name = Widen(std::string(name.begin(), name.end()));
    std::string data = line.substr(space + 1);
    e.existed = data != "-";
    if (e.name.empty() || (e.existed && !FromHex(data, &e.data))) return false;
    entries->push_back(e);
  }
  return !first;
}

// Like RestoreSuppress: false only when a backup exists but could not be applied (kept).
bool RestoreStartup() {
  g_startupApplied = false;
  if (GetFileAttributesW(StartupBackupPath().c_str()) == INVALID_FILE_ATTRIBUTES) return true;
  bool keyExisted = true;
  std::vector<ApprovedEntry> entries;
  if (!ReadStartupBackup(&keyExisted, &entries)) {
    Log("startup backup unreadable; keeping it");
    return false;
  }
  bool ok = true;
  for (const ApprovedEntry& e : entries) ok = WriteApproved(e.name, e.existed, e.data) && ok;
  if (!ok) {
    Log("startup restore failed");
    return false;
  }
  if (!keyExisted) DeleteUserKeyIfEmpty(kApprovedKey);
  DeleteFileW(StartupBackupPath().c_str());
  Log("startup restored entries=%zu", entries.size());
  return true;
}

bool ApplyStartup() {
  if (!RestoreStartup()) return false;
  bool keyExisted = UserKeyExists(kApprovedKey);
  FILETIME now{};
  GetSystemTimeAsFileTime(&now);
  std::vector<ApprovedEntry> entries;
  for (const std::wstring& name : RunEntryNames()) {
    ApprovedEntry e;
    e.name = name;
    if (!ReadApproved(name, &e.existed, &e.data)) continue;
    if (e.existed && !e.data.empty() && (e.data[0] & 1)) continue;  // the user already disabled it
    entries.push_back(e);
  }
  if (entries.empty()) return true;
  if (!WriteStartupBackup(keyExisted, entries)) return false;
  g_startupTime = now;
  // Byte 0 = 3 marks the entry disabled; bytes 4..11 hold when, as Task Manager writes it.
  std::vector<BYTE> disabled(12, 0);
  disabled[0] = 3;
  memcpy(disabled.data() + 4, &now, sizeof now);
  for (const ApprovedEntry& e : entries) {
    if (!WriteApproved(e.name, true, disabled)) {
      RestoreStartup();
      return false;
    }
  }
  g_startupApplied = true;
  g_startupAt = GetTickCount();
  Log("startup items disabled entries=%zu key=%d", entries.size(), keyExisted ? 1 : 0);
  return true;
}

// Explorer in the child creates these volatile keys once it has begun the startup items;
// keys written before this host disabled them belong to an earlier session with that id.
bool ChildStartupDone(ULONG child) {
  std::wstring base = L"Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SessionInfo\\" + std::to_wstring(child);
  FILETIME startup{}, run{};
  if (!UserKeyExists(base + L"\\StartupHasBeenRun", &startup) || !UserKeyExists(base + L"\\RunStuffHasBeenRun", &run)) return false;
  return CompareFileTime(&startup, &g_startupTime) >= 0 && CompareFileTime(&run, &g_startupTime) >= 0;
}

void CheckStartup(ULONG child) {
  if (!g_startupApplied) return;
  DWORD elapsed = GetTickCount() - g_startupAt;
  if (elapsed < kStartupMinMs) return;
  bool done = child && ChildStartupDone(child);
  if (!done && elapsed < kStartupMaxMs) return;
  Log("startup items %s child=%lu after %lums", done ? "done" : "timed out", child, GetTickCount() - g_startupAt);
  RestoreStartup();
}

// ---------- pipe ----------

bool PipeWrite(const std::string& line) {
  if (g_pipe == INVALID_HANDLE_VALUE) return false;
  std::string data = line + "\n";
  EnterCriticalSection(&g_writeLock);
  OVERLAPPED ov{};
  ov.hEvent = g_writeEvent;
  ResetEvent(g_writeEvent);
  DWORD written = 0;
  BOOL ok = WriteFile(g_pipe, data.data(), (DWORD)data.size(), &written, &ov);
  if (!ok && GetLastError() == ERROR_IO_PENDING) ok = GetOverlappedResult(g_pipe, &ov, &written, TRUE);
  LeaveCriticalSection(&g_writeLock);
  return ok && written == data.size();
}

void Reply(const std::string& id, const std::string& fields = {}) { PipeWrite(id + "\tok" + (fields.empty() ? "" : "\t" + fields)); }
void Fail(const std::string& id, const char* code, const std::string& msg) { PipeWrite(id + "\terr\t" + code + "\t" + msg); }

std::wstring CurrentUserSid() {
  HANDLE token = nullptr;
  std::wstring result;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return result;
  BYTE buffer[256];
  DWORD size = 0;
  if (GetTokenInformation(token, TokenUser, buffer, sizeof buffer, &size)) {
    LPWSTR text = nullptr;
    if (ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(buffer)->User.Sid, &text)) {
      result = text;
      LocalFree(text);
    }
  }
  CloseHandle(token);
  return result;
}

HANDLE CreateUserPipeServer(const std::wstring& name, DWORD outBytes, DWORD inBytes) {
  std::wstring sid = CurrentUserSid();
  if (sid.empty()) return INVALID_HANDLE_VALUE;
  std::wstring sddl = L"D:P(A;;GA;;;" + sid + L")";
  SECURITY_ATTRIBUTES sa{sizeof sa};
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &sa.lpSecurityDescriptor, nullptr))
    return INVALID_HANDLE_VALUE;
  HANDLE pipe = CreateNamedPipeW(name.c_str(), PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
                                 PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, 1, outBytes,
                                 inBytes, 0, &sa);
  LocalFree(sa.lpSecurityDescriptor);
  return pipe;
}

HANDLE CreatePipeServer() { return CreateUserPipeServer(g_opt.pipe, 64 * 1024, 64 * 1024); }

void CloseFramePipe() {
  if (g_framePipe != INVALID_HANDLE_VALUE) {
    CloseHandle(g_framePipe);
    g_framePipe = INVALID_HANDLE_VALUE;
  }
  g_framePipeChild = 0;
}

// Cancels and drains pending kernel I/O on timeout/abort before returning so a stack OVERLAPPED
// or buffer is never written after its frame returns.
bool WaitOverlappedIo(HANDLE file, OVERLAPPED* ov, DWORD timeoutMs, HANDLE stopEvent, DWORD* transferred) {
  *transferred = 0;
  HANDLE handles[2] = {ov->hEvent, stopEvent};
  DWORD count = stopEvent ? 2u : 1u;
  if (WaitForMultipleObjects(count, handles, FALSE, timeoutMs) != WAIT_OBJECT_0) {
    CancelIoEx(file, ov);
    GetOverlappedResult(file, ov, transferred, TRUE);
    return false;
  }
  return GetOverlappedResult(file, ov, transferred, FALSE) != FALSE;
}

DWORD WINAPI PipeThread(LPVOID) {
  HANDLE readEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  OVERLAPPED ov{};
  ov.hEvent = readEvent;
  BOOL connected = ConnectNamedPipe(g_pipe, &ov);
  DWORD ignored = 0;
  if (!connected) {
    DWORD err = GetLastError();
    if (err == ERROR_IO_PENDING) connected = GetOverlappedResult(g_pipe, &ov, &ignored, TRUE);
    else connected = err == ERROR_PIPE_CONNECTED;
  }
  ULONG clientPid = 0;
  if (!connected || !GetNamedPipeClientProcessId(g_pipe, &clientPid) ||
      (g_opt.parentPid && clientPid != g_opt.parentPid)) {
    Log("pipe client rejected connected=%d pid=%lu", connected, clientPid);
    PostMessageW(g_wnd, WM_APP_QUIT, 5, 0);
    CloseHandle(readEvent);
    return 0;
  }
  Log("pipe client pid=%lu", clientPid);
  std::string pending;
  char buffer[4096];
  for (;;) {
    ResetEvent(readEvent);
    DWORD read = 0;
    BOOL ok = ReadFile(g_pipe, buffer, sizeof buffer, &read, &ov);
    if (!ok && GetLastError() == ERROR_IO_PENDING) ok = GetOverlappedResult(g_pipe, &ov, &read, TRUE);
    if (!ok || read == 0) break;
    pending.append(buffer, read);
    if (pending.size() > 64 * 1024) break;  // malformed client
    size_t nl;
    while ((nl = pending.find('\n')) != std::string::npos) {
      std::string line = pending.substr(0, nl);
      pending.erase(0, nl + 1);
      if (!line.empty() && line.back() == '\r') line.pop_back();
      if (!line.empty()) PostMessageW(g_wnd, WM_APP_REQUEST, 0, (LPARAM) new std::string(line));
    }
  }
  Log("pipe client gone");
  PostMessageW(g_wnd, WM_APP_QUIT, 0, 1);
  CloseHandle(readEvent);
  return 0;
}

DWORD WINAPI ParentWatch(LPVOID handle) {
  WaitForSingleObject((HANDLE)handle, INFINITE);
  Log("parent exited");
  PostMessageW(g_wnd, WM_APP_QUIT, 0, 1);
  return 0;
}

DWORD WINAPI Watchdog(LPVOID) {
  Sleep(kWatchdogMs);
  Log("watchdog: forced exit");
  RestoreSuppress();
  RestoreStartup();
  ExitProcess(g_exitCode ? (UINT)g_exitCode : 3u);
}

// ---------- credentials (Windows Credential Manager) ----------

struct SessionAccount {
  bool microsoft = false;
  std::wstring domain, user, provider, principal;
};

void WipeString(std::wstring* s) {
  if (s && !s->empty()) {
    SecureZeroMemory(s->data(), s->size() * sizeof(wchar_t));
    s->clear();
  }
}

void WipeNarrow(std::string* s) {
  if (s && !s->empty()) {
    SecureZeroMemory(s->data(), s->size());
    s->clear();
  }
}

bool ValidCredTarget(const std::wstring& target) {
  if (target != kCredTargetPrefix && target.rfind(L"MiniMax/ShadowDesktop-", 0) != 0) return false;
  if (target.size() > 128) return false;
  for (wchar_t c : target)
    if (c < 0x20 || c == L'\t') return false;
  return true;
}

SessionAccount QuerySessionAccount() {
  SessionAccount acc;
  LPWSTR wtsUser = nullptr, wtsDom = nullptr;
  DWORD bytes = 0;
  if (WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTSUserName, &wtsUser, &bytes) && wtsUser) {
    acc.user = wtsUser;
    WTSFreeMemory(wtsUser);
  }
  if (WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTSDomainName, &wtsDom, &bytes) && wtsDom) {
    acc.domain = wtsDom;
    WTSFreeMemory(wtsDom);
  }
  if (!acc.user.empty()) {
    USER_INFO_24* u24 = nullptr;
    if (NetUserGetInfo(nullptr, acc.user.c_str(), 24, reinterpret_cast<LPBYTE*>(&u24)) == NERR_Success && u24) {
      if (u24->usri24_internet_identity && u24->usri24_internet_principal_name && u24->usri24_internet_principal_name[0]) {
        acc.microsoft = true;
        acc.provider = (u24->usri24_internet_provider_name && u24->usri24_internet_provider_name[0])
                           ? u24->usri24_internet_provider_name
                           : L"MicrosoftAccount";
        acc.principal = u24->usri24_internet_principal_name;
      }
      NetApiBufferFree(u24);
    }
  }
  return acc;
}

std::wstring DefaultAccountUsername(const SessionAccount& acc) {
  if (acc.microsoft) return acc.provider + L"\\" + acc.principal;
  if (!acc.domain.empty() && !acc.user.empty()) return acc.domain + L"\\" + acc.user;
  return acc.user;
}

// Per-process salted FNV-1a tag so an older failing Connect() never deletes a newer credential
// saved while the connection was still in flight, even within the same FILETIME tick.
ULONG64 CredentialDigest(const wchar_t* user, const wchar_t* pass, size_t passChars) {
  if (!g_credSalt) {
    LARGE_INTEGER qpc{};
    QueryPerformanceCounter(&qpc);
    g_credSalt = ((ULONG64)GetCurrentProcessId() << 32) ^ (ULONG64)qpc.QuadPart ^ GetTickCount64() ^ 0x9e3779b97f4a7c15ULL;
  }
  ULONG64 h = 14695981039346656037ULL ^ g_credSalt;
  auto mix = [&](const void* data, size_t bytes) {
    const auto* p = static_cast<const unsigned char*>(data);
    for (size_t i = 0; i < bytes; ++i) { h ^= p[i]; h *= 1099511628211ULL; }
  };
  if (user) mix(user, wcslen(user) * sizeof(wchar_t));
  const wchar_t sep = L'\n';
  mix(&sep, sizeof sep);
  if (pass && passChars) mix(pass, passChars * sizeof(wchar_t));
  return h;
}

bool ReadSavedCredentials(
    std::wstring* storedUser,
    std::wstring* password,
    FILETIME* written = nullptr,
    ULONG64* digest = nullptr) {
  PCREDENTIALW cred = nullptr;
  if (!CredReadW(g_opt.credTarget.c_str(), CRED_TYPE_GENERIC, 0, &cred) || !cred) return false;
  bool ok = cred->UserName && cred->UserName[0] && cred->CredentialBlob &&
            cred->CredentialBlobSize >= sizeof(wchar_t) && (cred->CredentialBlobSize % sizeof(wchar_t)) == 0;
  if (ok) {
    size_t chars = cred->CredentialBlobSize / sizeof(wchar_t);
    const auto* blob = reinterpret_cast<const wchar_t*>(cred->CredentialBlob);
    if (storedUser) *storedUser = cred->UserName;
    if (password) password->assign(blob, chars);
    if (written) *written = cred->LastWritten;
    if (digest) *digest = CredentialDigest(cred->UserName, blob, chars);
  }
  if (cred->CredentialBlob && cred->CredentialBlobSize)
    SecureZeroMemory(cred->CredentialBlob, cred->CredentialBlobSize);
  CredFree(cred);
  return ok;
}

bool ClearSavedCredentials() {
  return CredDeleteW(g_opt.credTarget.c_str(), CRED_TYPE_GENERIC, 0) || GetLastError() == ERROR_NOT_FOUND;
}

bool ClearSavedCredentialsIfUnchanged(const FILETIME& expectedWritten, ULONG64 expectedDigest) {
  FILETIME currentWritten{};
  ULONG64 currentDigest = 0;
  if (!ReadSavedCredentials(nullptr, nullptr, &currentWritten, &currentDigest)) return true;
  if (currentWritten.dwLowDateTime != expectedWritten.dwLowDateTime ||
      currentWritten.dwHighDateTime != expectedWritten.dwHighDateTime ||
      currentDigest != expectedDigest) {
    return false;
  }
  return ClearSavedCredentials();
}

// A machine DWORD, or -1 when it is absent or unreadable.
long MachineDword(const wchar_t* key, const wchar_t* name) {
  DWORD value = 0, size = sizeof value;
  LSTATUS st = RegGetValueW(HKEY_LOCAL_MACHINE, key, name, RRF_RT_REG_DWORD, nullptr, &value, &size);
  return st == ERROR_SUCCESS ? (long)value : -1L;
}

// Windows 11 "For improved security, only allow Windows Hello sign-in for Microsoft accounts on
// this device" (CloudAP pwdlesspolicy: EnablePasswordlessExperience overrides DevicePasswordLessBuildVersion>=2).
bool MicrosoftPasswordlessEnabled() {
  long policy = MachineDword(kPasswordLessKey, kEnablePasswordlessValue);
  if (policy >= 0) return policy > 0;
  return MachineDword(kPasswordLessKey, kPasswordLessBuildValue) >= 2;
}

std::string SanitizeTabLine(std::string s) {
  for (char& c : s)
    if (c == '\t' || c == '\r' || c == '\n' || c == '\0') c = ' ';
  return s;
}

int PrintAccountInfo() {
  SessionAccount acc = QuerySessionAccount();
  std::wstring savedUser;
  bool saved = ReadSavedCredentials(&savedUser, nullptr);
  std::string line = std::string("kind=") + (acc.microsoft ? "microsoft" : "local") + "\tusername=" +
                     SanitizeTabLine(Narrow(DefaultAccountUsername(acc))) + "\tsaved=" + (saved ? "1" : "0");
  if (saved) line += "\tsavedUser=" + SanitizeTabLine(Narrow(savedUser));
  if (acc.microsoft && MicrosoftPasswordlessEnabled()) line += "\tpasswordless=1";
  line += "\n";
  HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
  if (out && out != INVALID_HANDLE_VALUE) {
    DWORD written = 0;
    WriteFile(out, line.data(), (DWORD)line.size(), &written, nullptr);
  }
  return 0;
}

int SaveCredentialsFromStdin() {
  HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
  if (!in || in == INVALID_HANDLE_VALUE) return 2;
  std::string buf;
  char chunk[512];
  for (;;) {
    DWORD read = 0;
    BOOL ok = ReadFile(in, chunk, sizeof chunk, &read, nullptr);
    if (read > 0) {
      buf.append(chunk, read);
      SecureZeroMemory(chunk, sizeof chunk);
      if (buf.size() > 4096) { WipeNarrow(&buf); return 2; }
    }
    if (!ok || read == 0) break;
  }
  SecureZeroMemory(chunk, sizeof chunk);
  size_t nl = buf.find('\n');
  if (nl == std::string::npos) { WipeNarrow(&buf); return 2; }
  std::string rawUser = buf.substr(0, nl);
  std::string rawPass = buf.substr(nl + 1);
  WipeNarrow(&buf);
  if (!rawUser.empty() && rawUser.back() == '\r') rawUser.pop_back();
  size_t nl2 = rawPass.find('\n');
  if (nl2 != std::string::npos) {
    std::string trimmed = rawPass.substr(0, nl2);
    WipeNarrow(&rawPass);
    rawPass.swap(trimmed);
    WipeNarrow(&trimmed);
  }
  if (!rawPass.empty() && rawPass.back() == '\r') rawPass.pop_back();
  std::wstring user = rawUser.empty() ? std::wstring{} : Widen(rawUser);
  std::wstring pass = rawPass.empty() ? std::wstring{} : Widen(rawPass);
  bool invalidUtf8 = (!rawUser.empty() && user.empty()) || (!rawPass.empty() && pass.empty());
  WipeNarrow(&rawUser);
  WipeNarrow(&rawPass);
  if (invalidUtf8 || pass.empty() || pass.size() > 512 || user.size() > 512) { WipeString(&pass); return 2; }
  while (!user.empty() && (user.front() == L' ' || user.front() == L'\t')) user.erase(user.begin());
  while (!user.empty() && (user.back() == L' ' || user.back() == L'\t')) user.pop_back();
  for (wchar_t c : user)
    if (c < 0x20) { WipeString(&pass); return 2; }
  for (wchar_t c : pass)
    if (c == L'\0' || c == L'\r' || c == L'\n') { WipeString(&pass); return 2; }
  if (user.empty()) user = DefaultAccountUsername(QuerySessionAccount());
  if (user.empty()) { WipeString(&pass); return 15; }
  CREDENTIALW cred{};
  cred.Type = CRED_TYPE_GENERIC;
  cred.TargetName = const_cast<LPWSTR>(g_opt.credTarget.c_str());
  cred.Persist = CRED_PERSIST_LOCAL_MACHINE;
  cred.UserName = const_cast<LPWSTR>(user.c_str());
  cred.CredentialBlobSize = (DWORD)(pass.size() * sizeof(wchar_t));
  cred.CredentialBlob = reinterpret_cast<LPBYTE>(pass.data());
  BOOL ok = CredWriteW(&cred, 0);
  WipeString(&pass);
  return ok ? 0 : 15;
}

void ParseRdpUser(const std::wstring& stored, const SessionAccount& acc, std::wstring* domain, std::wstring* user) {
  size_t slash = stored.find(L'\\');
  if (slash != std::wstring::npos) {
    *domain = stored.substr(0, slash);
    *user = stored.substr(slash + 1);
    if (*domain == L"." && !acc.domain.empty()) *domain = acc.domain;
    return;
  }
  if (stored.find(L'@') != std::wstring::npos) {
    if (acc.microsoft && !acc.principal.empty() && !_wcsicmp(stored.c_str(), acc.principal.c_str()))
      *domain = acc.provider;
    else
      domain->clear();
    *user = stored;
    return;
  }
  *domain = acc.domain;
  *user = stored;
}

std::set<DWORD> CredBrokerPids(DWORD session) {
  std::set<DWORD> out;
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE) return out;
  PROCESSENTRY32W entry{sizeof entry};
  for (BOOL more = Process32FirstW(snap, &entry); more; more = Process32NextW(snap, &entry)) {
    DWORD in = 0;
    if (!_wcsicmp(entry.szExeFile, L"CredentialUIBroker.exe") &&
        ProcessIdToSessionId(entry.th32ProcessID, &in) && in == session) {
      out.insert(entry.th32ProcessID);
    }
  }
  CloseHandle(snap);
  return out;
}

bool HasNewCredBroker() {
  if (!g_hasOwnSession) return false;
  for (DWORD pid : CredBrokerPids(g_ownSession))
    if (g_credBrokerBefore.find(pid) == g_credBrokerBefore.end()) return true;
  return false;
}

// ---------- RDP ActiveX ----------

HRESULT Invoke(IDispatch* d, const wchar_t* name, WORD flags, VARIANT* arg, VARIANT* result) {
  DISPID id;
  LPOLESTR n = const_cast<LPOLESTR>(name);
  HRESULT hr = d->GetIDsOfNames(IID_NULL, &n, 1, LOCALE_USER_DEFAULT, &id);
  if (FAILED(hr)) return hr;
  DISPPARAMS params{};
  DISPID put = DISPID_PROPERTYPUT;
  if (arg) {
    params.cArgs = 1;
    params.rgvarg = arg;
    if (flags == DISPATCH_PROPERTYPUT) { params.cNamedArgs = 1; params.rgdispidNamedArgs = &put; }
  }
  return d->Invoke(id, IID_NULL, LOCALE_USER_DEFAULT, flags, &params, result, nullptr, nullptr);
}
HRESULT PutLong(IDispatch* d, const wchar_t* n, long v) { VARIANT a; VariantInit(&a); a.vt = VT_I4; a.lVal = v; return Invoke(d, n, DISPATCH_PROPERTYPUT, &a, nullptr); }
HRESULT PutBool(IDispatch* d, const wchar_t* n, bool v) { VARIANT a; VariantInit(&a); a.vt = VT_BOOL; a.boolVal = v ? VARIANT_TRUE : VARIANT_FALSE; return Invoke(d, n, DISPATCH_PROPERTYPUT, &a, nullptr); }
HRESULT PutString(IDispatch* d, const wchar_t* n, const wchar_t* v) {
  VARIANT a; VariantInit(&a); a.vt = VT_BSTR; a.bstrVal = SysAllocString(v);
  HRESULT hr = Invoke(d, n, DISPATCH_PROPERTYPUT, &a, nullptr);
  VariantClear(&a);
  return hr;
}
HRESULT PutSecretString(IDispatch* d, const wchar_t* n, const std::wstring& secret) {
  VARIANT a; VariantInit(&a); a.vt = VT_BSTR;
  a.bstrVal = SysAllocStringLen(secret.data(), (UINT)secret.size());
  HRESULT hr = Invoke(d, n, DISPATCH_PROPERTYPUT, &a, nullptr);
  if (a.bstrVal) SecureZeroMemory(a.bstrVal, SysStringByteLen(a.bstrVal));
  VariantClear(&a);
  return hr;
}
long GetLong(IDispatch* d, const wchar_t* n) {
  if (!d) return -1;
  VARIANT r; VariantInit(&r);
  if (FAILED(Invoke(d, n, DISPATCH_PROPERTYGET, nullptr, &r)) || FAILED(VariantChangeType(&r, &r, 0, VT_I4))) return -1;
  return r.lVal;
}
IDispatch* GetDispatch(IDispatch* d, const wchar_t* n) {
  VARIANT r; VariantInit(&r);
  if (FAILED(Invoke(d, n, DISPATCH_PROPERTYGET, nullptr, &r)) || r.vt != VT_DISPATCH) { VariantClear(&r); return nullptr; }
  return r.pdispVal;
}
HRESULT CallMethod(IDispatch* d, const wchar_t* n) { return d ? Invoke(d, n, DISPATCH_METHOD, nullptr, nullptr) : E_POINTER; }

struct Site final : IOleClientSite, IOleInPlaceSite, IOleInPlaceFrame, IDispatch {
  STDMETHODIMP QueryInterface(REFIID r, void** p) override {
    *p = nullptr;
    if (r == IID_IUnknown || r == IID_IOleClientSite) *p = static_cast<IOleClientSite*>(this);
    else if (r == IID_IOleWindow || r == IID_IOleInPlaceSite) *p = static_cast<IOleInPlaceSite*>(this);
    else if (r == IID_IOleInPlaceFrame || r == IID_IOleInPlaceUIWindow) *p = static_cast<IOleInPlaceFrame*>(this);
    else if (r == IID_IDispatch) *p = static_cast<IDispatch*>(this);
    else return E_NOINTERFACE;
    return S_OK;
  }
  // Static lifetime: the site outlives every control reference.
  STDMETHODIMP_(ULONG) AddRef() override { return 2; }
  STDMETHODIMP_(ULONG) Release() override { return 1; }
  STDMETHODIMP SaveObject() override { return E_NOTIMPL; }
  STDMETHODIMP GetMoniker(DWORD, DWORD, IMoniker**) override { return E_NOTIMPL; }
  STDMETHODIMP GetContainer(IOleContainer** c) override { *c = nullptr; return E_NOINTERFACE; }
  STDMETHODIMP ShowObject() override { return S_OK; }
  STDMETHODIMP OnShowWindow(BOOL) override { return S_OK; }
  STDMETHODIMP RequestNewObjectLayout() override { return E_NOTIMPL; }
  STDMETHODIMP GetWindow(HWND* h) override { *h = g_wnd; return S_OK; }
  STDMETHODIMP ContextSensitiveHelp(BOOL) override { return S_OK; }
  STDMETHODIMP CanInPlaceActivate() override { return S_OK; }
  STDMETHODIMP OnInPlaceActivate() override { return S_OK; }
  STDMETHODIMP OnUIActivate() override { return S_OK; }
  STDMETHODIMP GetWindowContext(IOleInPlaceFrame** f, IOleInPlaceUIWindow** d, LPRECT pos, LPRECT clip, LPOLEINPLACEFRAMEINFO i) override {
    *f = this; *d = nullptr;
    GetClientRect(g_wnd, pos); *clip = *pos;
    i->fMDIApp = FALSE; i->hwndFrame = g_wnd; i->haccel = nullptr; i->cAccelEntries = 0;
    return S_OK;
  }
  STDMETHODIMP Scroll(SIZE) override { return S_FALSE; }
  STDMETHODIMP OnUIDeactivate(BOOL) override { return S_OK; }
  STDMETHODIMP OnInPlaceDeactivate() override { return S_OK; }
  STDMETHODIMP DiscardUndoState() override { return S_OK; }
  STDMETHODIMP DeactivateAndUndo() override { return S_OK; }
  STDMETHODIMP OnPosRectChange(LPCRECT) override { return S_OK; }
  STDMETHODIMP GetBorder(LPRECT) override { return INPLACE_E_NOTOOLSPACE; }
  STDMETHODIMP RequestBorderSpace(LPCBORDERWIDTHS) override { return INPLACE_E_NOTOOLSPACE; }
  STDMETHODIMP SetBorderSpace(LPCBORDERWIDTHS) override { return S_OK; }
  STDMETHODIMP SetActiveObject(IOleInPlaceActiveObject*, LPCOLESTR) override { return S_OK; }
  STDMETHODIMP InsertMenus(HMENU, LPOLEMENUGROUPWIDTHS) override { return S_OK; }
  STDMETHODIMP SetMenu(HMENU, HOLEMENU, HWND) override { return S_OK; }
  STDMETHODIMP RemoveMenus(HMENU) override { return S_OK; }
  STDMETHODIMP SetStatusText(LPCOLESTR) override { return S_OK; }
  STDMETHODIMP EnableModeless(BOOL) override { return S_OK; }
  STDMETHODIMP TranslateAccelerator(LPMSG, WORD) override { return S_FALSE; }
  STDMETHODIMP GetTypeInfoCount(UINT* n) override { *n = 0; return S_OK; }
  STDMETHODIMP GetTypeInfo(UINT, LCID, ITypeInfo**) override { return E_NOTIMPL; }
  STDMETHODIMP GetIDsOfNames(REFIID, LPOLESTR*, UINT, LCID, DISPID*) override { return E_NOTIMPL; }
  STDMETHODIMP Invoke(DISPID id, REFIID, LCID, WORD, DISPPARAMS*, VARIANT* r, EXCEPINFO*, UINT*) override {
    if (id == DISPID_AMBIENT_USERMODE && r) { r->vt = VT_BOOL; r->boolVal = VARIANT_TRUE; return S_OK; }
    return DISP_E_MEMBERNOTFOUND;
  }
};
Site g_site;

// The topmost ordinary window of the physical desktop, for returning the foreground.
BOOL CALLBACK FindDesktopWindow(HWND w, LPARAM out) {
  if (w == g_wnd || !IsWindowVisible(w) || IsIconic(w) || GetWindow(w, GW_OWNER)) return TRUE;
  if (GetWindowLongPtrW(w, GWL_EXSTYLE) & (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)) return TRUE;
  BOOL cloaked = FALSE;
  if (SUCCEEDED(DwmGetWindowAttribute(w, DWMWA_CLOAKED, &cloaked, sizeof cloaked)) && cloaked) return TRUE;
  *reinterpret_cast<HWND*>(out) = w;
  return FALSE;
}

// Offscreen is the only unattended placement: minimized windows stop rendering and steal the
// foreground when restored. Takeover moves the control on screen for the user.
void Place(bool takeover) {
  HWND h = g_wnd;
  HWND previous = GetForegroundWindow();
  bool ownsForeground = previous && (previous == h || IsChild(h, previous));
  WINDOWPLACEMENT wp{sizeof wp};
  GetWindowPlacement(h, &wp);
  int cx = wp.rcNormalPosition.right - wp.rcNormalPosition.left;
  int cy = wp.rcNormalPosition.bottom - wp.rcNormalPosition.top;
  int x = g_home.left, y = g_home.top;
  if (!takeover) {
    x = GetSystemMetrics(SM_XVIRTUALSCREEN) + GetSystemMetrics(SM_CXVIRTUALSCREEN) + 200;
    y = GetSystemMetrics(SM_YVIRTUALSCREEN) + 200;
  }
  LONG_PTR ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
  ex = takeover ? (ex & ~WS_EX_NOACTIVATE) : (ex | WS_EX_NOACTIVATE);
  SetWindowLongPtrW(h, GWL_EXSTYLE, ex);
  wp.flags = 0;
  wp.showCmd = takeover ? SW_SHOWNORMAL : SW_SHOWNOACTIVATE;
  wp.rcNormalPosition = {x, y, x + cx, y + cy};
  SetWindowPlacement(h, &wp);
  SetWindowPos(h, HWND_NOTOPMOST, x, y, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED);
  if (g_ax) EnableWindow(g_ax, takeover ? TRUE : FALSE);
  if (takeover) {
    // Takeover from the preview arrives while MiniMax Code owns the foreground, so the lock
    // refuses a plain SetForegroundWindow; joining the foreground input queue lifts it.
    if (!SetForegroundWindow(h)) {
      HWND fg = GetForegroundWindow();
      DWORD fgThread = fg ? GetWindowThreadProcessId(fg, nullptr) : 0;
      DWORD self = GetCurrentThreadId();
      bool attached = fgThread && fgThread != self && AttachThreadInput(self, fgThread, TRUE);
      BringWindowToTop(h);
      BOOL ok = SetForegroundWindow(h);
      if (attached) AttachThreadInput(self, fgThread, FALSE);
      Log("foreground fallback attached=%d ok=%d", attached, ok);
    }
    // The control swallows the first click after it first receives focus; focus it up front.
    if (g_ax) SetFocus(g_ax);
  }
  if (!takeover && ownsForeground) {
    // Releasing an offscreen window that still has the keyboard would strand the user's input.
    // Only when the host still owns it: never take the foreground from an app the user chose.
    HWND next = nullptr;
    EnumWindows(FindDesktopWindow, reinterpret_cast<LPARAM>(&next));
    if (!next) next = GetShellWindow();
    BOOL ok = next && SetForegroundWindow(next);
    Log("foreground returned ok=%d", ok);
  }
  g_takeover = takeover;
  Log("placement takeover=%d at %d,%d", takeover, x, y);
}

// Group Policy overrides RDP-Tcp: 0 turns off Network Level Authentication (CredSSP SSO
// delegation), so connecting without explicit credentials lands on an offscreen LogonUI prompt.
bool RdpNlaEnabled() {
  long policy = MachineDword(kTsPolicyKey, kUserAuthValue);
  if (policy >= 0) return policy > 0;
  return MachineDword(kRdpTcpKey, kUserAuthValue) != 0;
}

// When saved credentials are supplied, mstscax must not open a CredentialUIBroker prompt on the
// user's desktop if CredSSP rejects them: with prompting off, mstscax disconnects to connected=0
// so Poll() trips the single-strike circuit breaker (auth=rejected) and clears the bad password.
HRESULT SetAllowPromptingForCredentials(IUnknown* control, bool allow, bool resetPassword = false) {
  if (!control) return E_POINTER;
  void* raw = nullptr;
  HRESULT hr = control->QueryInterface(IID_IMsRdpClientNonScriptable5, &raw);
  if (FAILED(hr) || !raw) return FAILED(hr) ? hr : E_NOINTERFACE;
  const auto* vtbl = *reinterpret_cast<IMsRdpClientNonScriptable5Vtbl* const*>(raw);
  if (resetPassword) vtbl->ResetPassword(raw);
  VARIANT_BOOL desired = allow ? VARIANT_TRUE : VARIANT_FALSE;
  hr = vtbl->put_AllowPromptingForCredentials(raw, desired);
  if (SUCCEEDED(hr)) {
    VARIANT_BOOL actual = desired;
    if (SUCCEEDED(vtbl->get_AllowPromptingForCredentials(raw, &actual)) && (actual != VARIANT_FALSE) != allow) {
      hr = E_UNEXPECTED;
    }
  }
  vtbl->Release(raw);
  return hr;
}

// Connect pumps COM messages, so a pipe request can re-enter while the call is still running.
bool g_connectCalling = false;
// Disconnect is asynchronous; a second Disconnect while one is in flight throws DISP_E_EXCEPTION.
bool g_disconnecting = false;
bool g_everAppliedSavedCreds = false;

HRESULT DisconnectRdp() {
  if (!g_rdp || GetLong(g_rdp, L"Connected") == 0) {
    g_disconnecting = false;
    return S_FALSE;
  }
  if (g_disconnecting) return S_FALSE;
  g_disconnecting = true;
  HRESULT hr = CallMethod(g_rdp, L"Disconnect");
  if (FAILED(hr)) g_disconnecting = false;
  return hr;
}

HRESULT Connect() {
  g_disconnecting = false;
  g_hasOwnSession = ProcessIdToSessionId(GetCurrentProcessId(), &g_ownSession) != FALSE;
  g_credBrokerBefore = g_hasOwnSession ? CredBrokerPids(g_ownSession) : std::set<DWORD>{};
  g_credBrokerTicks = 0;
  g_authState.clear();
  g_sawConnecting = false;
  g_usedSavedCreds = false;
  g_usedCredWritten = {};
  g_usedCredDigest = 0;
  std::wstring storedUser, password;
  FILETIME credWritten{};
  ULONG64 credDigest = 0;
  IUnknown* control = g_ole ? static_cast<IUnknown*>(g_ole) : static_cast<IUnknown*>(g_rdp);
  if (ReadSavedCredentials(&storedUser, &password, &credWritten, &credDigest)) {
    SessionAccount acc = QuerySessionAccount();
    std::wstring domain, user;
    ParseRdpUser(storedUser, acc, &domain, &user);
    if (!user.empty()) {
      PutString(g_rdp, L"Domain", domain.c_str());
      PutString(g_rdp, L"UserName", user.c_str());
      if (IDispatch* adv = GetDispatch(g_rdp, L"AdvancedSettings2")) {
        PutSecretString(adv, L"ClearTextPassword", password);
        adv->Release();
      }
      g_usedSavedCreds = true;
      g_everAppliedSavedCreds = true;
      g_usedCredWritten = credWritten;
      g_usedCredDigest = credDigest;
      HRESULT promptHr = SetAllowPromptingForCredentials(control, false);
      Log("credentials applied saved=1 allowPrompt=0 hr=0x%08X nla=%ld/%ld promptForPassword=%ld/%ld passwordless=%ld/%ld",
          (unsigned)promptHr, MachineDword(kRdpTcpKey, kUserAuthValue), MachineDword(kTsPolicyKey, kUserAuthValue),
          MachineDword(kRdpTcpKey, kPromptForPasswordValue), MachineDword(kTsPolicyKey, kPromptForPasswordValue),
          MachineDword(kPasswordLessKey, kPasswordLessBuildValue),
          MachineDword(kPasswordLessKey, kEnablePasswordlessValue));
    }
    WipeString(&password);
  }
  if (!g_usedSavedCreds) {
    bool resetPrev = g_everAppliedSavedCreds;
    if (resetPrev) {
      PutString(g_rdp, L"Domain", L"");
      PutString(g_rdp, L"UserName", L"");
      g_everAppliedSavedCreds = false;
    }
    HRESULT promptHr = SetAllowPromptingForCredentials(control, true, resetPrev);
    if (FAILED(promptHr)) Log("SetAllowPromptingForCredentials(1) hr=0x%08X", (unsigned)promptHr);
  }
  if (!g_usedSavedCreds && !RdpNlaEnabled()) {
    g_authState = "required";
    Log("credentials required before connect: NLA disabled (UserAuthentication=0) and no saved credentials");
    return S_FALSE;
  }
  g_connectCalling = true;
  HRESULT hr = CallMethod(g_rdp, L"Connect");
  g_connectCalling = false;
  if (SUCCEEDED(hr)) g_sawConnecting = true;
  return hr;
}

// The port of the Remote Desktop listener: 3389 unless an administrator moved it.
long RdpPort() {
  DWORD port = 0, size = sizeof port;
  LSTATUS st = RegGetValueW(HKEY_LOCAL_MACHINE, kRdpTcpKey, L"PortNumber", RRF_RT_REG_DWORD, nullptr, &port, &size);
  bool valid = st == ERROR_SUCCESS && port >= 1 && port <= 65535;
  Log("rdp port=%lu configured=%d", valid ? port : 3389UL, valid ? 1 : 0);
  return valid ? (long)port : 3389L;
}

bool StartRdp() {
  IUnknown* unknown = nullptr;
  HRESULT hr = CoCreateInstance(CLSID_MsRdpClient, nullptr, CLSCTX_INPROC_SERVER, IID_IUnknown, (void**)&unknown);
  Log("CoCreateInstance hr=0x%08X", hr);
  if (FAILED(hr)) return false;
  bool ok = false;
  do {
    if (FAILED(unknown->QueryInterface(IID_IOleObject, (void**)&g_ole))) break;
    g_ole->SetClientSite(&g_site);
    IPersistStreamInit* persist = nullptr;
    if (SUCCEEDED(unknown->QueryInterface(IID_IPersistStreamInit, (void**)&persist))) { persist->InitNew(); persist->Release(); }
    RECT rc;
    GetClientRect(g_wnd, &rc);
    hr = g_ole->DoVerb(OLEIVERB_INPLACEACTIVATE, nullptr, &g_site, 0, g_wnd, &rc);
    Log("DoVerb hr=0x%08X", hr);
    if (FAILED(hr)) break;
    unknown->QueryInterface(IID_IOleInPlaceObject, (void**)&g_ipo);
    if (g_ipo) { g_ipo->GetWindow(&g_ax); g_ipo->SetObjectRects(&rc, &rc); }
    if (g_ax) EnableWindow(g_ax, FALSE);
    if (FAILED(unknown->QueryInterface(IID_IDispatch, (void**)&g_rdp))) break;

    IMsRdpExtendedSettings* ext = nullptr;
    if (FAILED(unknown->QueryInterface(IID_IMsRdpExtendedSettings, (void**)&ext))) break;
    VARIANT on; VariantInit(&on); on.vt = VT_BOOL; on.boolVal = VARIANT_TRUE;
    BSTR child = SysAllocString(L"ConnectToChildSession");
    hr = ext->put_Property(child, &on);
    SysFreeString(child);
    ext->Release();
    Log("ConnectToChildSession hr=0x%08X", hr);
    if (FAILED(hr)) break;

    PutString(g_rdp, L"Server", L"localhost");
    PutLong(g_rdp, L"DesktopWidth", g_opt.width);
    PutLong(g_rdp, L"DesktopHeight", g_opt.height);
    PutLong(g_rdp, L"ColorDepth", 32);
    if (IDispatch* adv = GetDispatch(g_rdp, L"AdvancedSettings7")) {
      PutLong(adv, L"RDPPort", RdpPort());
      PutBool(adv, L"EnableCredSspSupport", true);
      PutBool(adv, L"SmartSizing", true);
      adv->Release();
    }
    // Device redirection would bridge the isolated session back to the user's desktop.
    if (IDispatch* adv = GetDispatch(g_rdp, L"AdvancedSettings2")) {
      PutBool(adv, L"RedirectClipboard", false);
      PutBool(adv, L"RedirectDrives", false);
      PutBool(adv, L"RedirectPrinters", false);
      PutBool(adv, L"RedirectPorts", false);
      PutBool(adv, L"RedirectSmartCards", false);
      adv->Release();
    }
    if (IDispatch* sec = GetDispatch(g_rdp, L"SecuredSettings2")) {
      PutLong(sec, L"KeyboardHookMode", 0);
      PutLong(sec, L"AudioRedirectionMode", 2);
      sec->Release();
    }
    hr = Connect();
    Log("Connect hr=0x%08X", hr);
    ok = SUCCEEDED(hr);
  } while (false);
  unknown->Release();
  return ok;
}

// ---------- launch tasks ----------

// A launch task stays registered until teardown: deleting it right after RunEx cancels an
// instance that is still waiting for the child logon, and the driver then never starts.
// Tasks are named "<title> <host pid>-<n>"; hosts built before the rename used this prefix.
constexpr wchar_t kLegacyTaskPrefix[] = L"MiniMax Shadow Desktop ";
// RunEx accepted the run but the engine dropped the instance before starting it.
const HRESULT kLaunchDropped = HRESULT_FROM_WIN32(ERROR_NOT_READY);
std::vector<std::wstring> g_launchTasks;
// Launches awaiting their "launch check" log line (diagnostics only, see RunLaunchChecks).
struct LaunchCheck {
  std::wstring task, target;
  ULONG session;
  DWORD at;
};
std::vector<LaunchCheck> g_launchChecks;
void RunLaunchChecks();

// Launch tasks are registered and cleaned up in this one folder.
constexpr wchar_t kTaskFolder[] = L"\\";

// `step` names the failing stage for diagnostics. On failure both outputs are null.
HRESULT ConnectTaskFolder(ITaskService** service, ITaskFolder** folder, const char** step = nullptr) {
  *service = nullptr;
  *folder = nullptr;
  VARIANT empty; VariantInit(&empty);
  if (step) *step = "create";
  HRESULT hr = CoCreateInstance(CLSID_TaskScheduler, nullptr, CLSCTX_INPROC_SERVER, IID_ITaskService, (void**)service);
  if (FAILED(hr)) { *service = nullptr; return hr; }
  if (step) *step = "connect";
  hr = (*service)->Connect(empty, empty, empty, empty);
  if (SUCCEEDED(hr)) {
    BSTR root = SysAllocString(kTaskFolder);
    hr = (*service)->GetFolder(root, folder);
    SysFreeString(root);
  }
  if (FAILED(hr)) { (*service)->Release(); *service = nullptr; *folder = nullptr; }
  return hr;
}

bool IsDigit(wchar_t c) { return c >= L'0' && c <= L'9'; }

// Host PID in a launch task name, or 0 when the name is not one of this host's launch tasks.
DWORD LaunchTaskPid(const wchar_t* name) {
  if (wcsncmp(name, kTitlePrefix, wcslen(kTitlePrefix)) && wcsncmp(name, kLegacyTaskPrefix, wcslen(kLegacyTaskPrefix)))
    return 0;
  const wchar_t* tail = wcsrchr(name, L' ');
  if (!tail || !IsDigit(tail[1])) return 0;
  wchar_t* end = nullptr;
  DWORD pid = wcstoul(tail + 1, &end, 10);
  if (*end != L'-' || !IsDigit(end[1])) return 0;
  wcstoul(end + 1, &end, 10);
  return *end ? 0 : pid;
}

bool HostAlive(DWORD pid) {
  if (pid == GetCurrentProcessId()) return true;
  HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!h) return GetLastError() == ERROR_ACCESS_DENIED;
  DWORD code = 0;
  bool alive = GetExitCodeProcess(h, &code) && code == STILL_ACTIVE;
  CloseHandle(h);
  return alive;
}

// WTSGetChildSessionId keeps returning the last child session ID after an unauthenticated
// (pre-logon) child WinStation tears down on disconnect without a user logoff. Query RDS for the
// session's connect state so a destroyed WinStation (ERROR_FILE_NOT_FOUND /
// ERROR_CTX_WINSTATION_NOT_FOUND) is not mistaken for a live foreign session; every live state
// (including WTSDown) and other errors (including ERROR_ACCESS_DENIED on a SYSTEM-owned
// pre-logon LogonUI session) stay conservative and treat the session as present.
bool ChildSessionExists(ULONG id) {
  static ULONG loggedStale = 0;
  WTS_CONNECTSTATE_CLASS* state = nullptr;
  DWORD bytes = 0;
  if (WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, id, WTSConnectState, (LPWSTR*)&state, &bytes)) {
    if (state) WTSFreeMemory(state);
    if (loggedStale == id) loggedStale = 0;
    return true;
  }
  DWORD err = GetLastError();
  if (err != ERROR_FILE_NOT_FOUND && err != ERROR_CTX_WINSTATION_NOT_FOUND) return true;
  if (loggedStale != id) {
    loggedStale = id;
    Log("stale child session=%lu err=%lu", id, err);
  }
  return false;
}

// The RDP child session of this host, if one exists. A failed query, 0, the WTS_CURRENT_SESSION
// sentinel (0xFFFFFFFF), this host's own session and a destroyed session ID still cached by
// WTSGetChildSessionId are never a child: logging one of the first group off would end the user's
// physical session, and a destroyed ID would block the next connect as a foreign session.
bool ChildSession(ULONG* child) {
  *child = 0;
  ULONG id = 0;
  DWORD self = 0;
  if (!WTSGetChildSessionId(&id) || !id || id == WTS_CURRENT_SESSION) return false;
  if (!ProcessIdToSessionId(GetCurrentProcessId(), &self) || id == self) return false;
  if (!ChildSessionExists(id)) return false;
  *child = id;
  return true;
}

// Windows gives each user one child session, and other products (Power Automate Desktop's
// picture-in-picture) use it too. stateDir records the child this host created, by id and logon
// time, so a later host reuses its own leftover child but never connects to or logs off another.
// A logoff marks the record instead of deleting it: the child takes a few seconds to end, and the
// record is only dropped once ChildSession() no longer reports it.
std::wstring ChildRecordPath() { return g_opt.stateDir + L"\\" + kChildFile; }

// Per-user mirror holding only the child session id. The child session runs the user's startup
// items; MiniMax Code launched there reads this and exits (shadow-desktop-child-session.ts).
// It only matters while the child logs on, so a logoff or the host's teardown removes it.
std::wstring ChildMarkerPath() { return BackupDir() + L"\\" + kChildFile; }

void DropChildMarker() {
  // BackupDir() falls back to stateDir, where the marker path is the record itself.
  if (ChildMarkerPath() != ChildRecordPath()) DeleteFileW(ChildMarkerPath().c_str());
}

ULONG64 SessionLogonTime(ULONG id) {
  WTSINFOW* info = nullptr;
  DWORD bytes = 0;
  ULONG64 logon = 0;
  if (WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, id, WTSSessionInfo, (LPWSTR*)&info, &bytes) && info) {
    logon = (ULONG64)info->LogonTime.QuadPart;
    WTSFreeMemory(info);
  }
  return logon;
}

bool ChildHasSignedInUser(ULONG id) {
  if (SessionLogonTime(id) != 0) return true;
  LPWSTR user = nullptr;
  DWORD bytes = 0;
  bool hasUser = WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, id, WTSUserName, &user, &bytes) &&
                 user && user[0] != L'\0';
  if (user) WTSFreeMemory(user);
  return hasUser;
}

void RecordChild(ULONG id, ULONG64 logon, bool loggingOff = false) {
  FILE* f = nullptr;
  if (_wfopen_s(&f, ChildRecordPath().c_str(), L"wb") || !f) return;
  fprintf(f, loggingOff ? "%lu %llu logoff\n" : "%lu %llu\n", id, logon);
  fclose(f);
  if (loggingOff) {
    DropChildMarker();
  } else if (ChildMarkerPath() != ChildRecordPath() && !_wfopen_s(&f, ChildMarkerPath().c_str(), L"wb") && f) {
    fprintf(f, "%lu\n", id);
    fclose(f);
  }
  g_recordedChild = id;
  g_recordedLogon = logon;
  g_loggingOff = loggingOff;
}

void ForgetChild() {
  DeleteFileW(ChildRecordPath().c_str());
  DropChildMarker();
  g_recordedChild = 0;
  g_recordedLogon = 0;
  g_loggingOff = false;
}

// Keeps the record in step with the child session: drops it once the child is gone, and records
// the child that appeared after this host connected while none existed (g_mayRecord).
void TrackChild(long connected, ULONG child) {
  if (!child) {
    if (g_recordedChild) {
      ForgetChild();
      if (g_connectCalling || connected == 1 || connected == 2) g_mayRecord = true;
    }
  } else if ((connected == 1 || connected == 2) && g_mayRecord && !g_recordedChild) {
    RecordChild(child, SessionLogonTime(child));
    g_mayRecord = false;
  } else if (child == g_recordedChild && !g_recordedLogon) {
    if (ULONG64 logon = SessionLogonTime(child)) RecordChild(child, logon, g_loggingOff);
  }
}

// The only check before connecting to, launching into or logging off a child session.
bool OwnChild(ULONG child) {
  TrackChild(GetLong(g_rdp, L"Connected"), child);
  // A logon time of 0 was recorded before the logon finished; the id alone then has to do.
  return g_recordedChild && child == g_recordedChild && (!g_recordedLogon || g_recordedLogon == SessionLogonTime(child));
}

// True when a child session exists that this profile's hosts did not create.
bool ForeignChildSession() {
  ULONG child = 0;
  if (!ChildSession(&child)) { ForgetChild(); g_mayRecord = true; return false; }
  ULONG id = 0;
  ULONG64 logon = 0;
  char mark[8] = {};
  FILE* f = nullptr;
  bool read = false;
  if (!_wfopen_s(&f, ChildRecordPath().c_str(), L"rb") && f) {
    read = fscanf_s(f, "%lu %llu", &id, &logon) == 2;
    if (read && fscanf_s(f, "%7s", mark, (unsigned)sizeof mark) != 1) mark[0] = 0;
    fclose(f);
  }
  bool ours = read && id == child && (!logon || logon == SessionLogonTime(child));
  if (ours && !strcmp(mark, "logoff")) {
    // This profile's previous host logged the child off moments ago; let it finish ending
    // instead of reporting it as another product's session.
    DWORD start = GetTickCount();
    while (ChildSession(&child) && child == id && GetTickCount() - start < kLogoffSettleMs) Sleep(200);
    if (!ChildSession(&child)) {
      Log("previous child session=%lu ended", id);
      ForgetChild();
      g_mayRecord = true;
      return false;
    }
    ours = child == id && (!logon || logon == SessionLogonTime(child));
  }
  Log("existing child session=%lu ours=%d", child, ours ? 1 : 0);
  if (ours) { g_recordedChild = id; g_recordedLogon = logon; }
  return !ours;
}

// Deletes this host's launch tasks, plus tasks left by hosts that were killed before teardown.
void DeleteLaunchTasks() {
  ITaskService* service = nullptr;
  ITaskFolder* folder = nullptr;
  if (FAILED(ConnectTaskFolder(&service, &folder))) return;
  for (const std::wstring& name : g_launchTasks) {
    BSTR b = SysAllocString(name.c_str());
    folder->DeleteTask(b, 0);
    SysFreeString(b);
  }
  int own = (int)g_launchTasks.size(), stale = 0;
  g_launchTasks.clear();
  IRegisteredTaskCollection* tasks = nullptr;
  LONG count = 0;
  if (SUCCEEDED(folder->GetTasks(TASK_ENUM_HIDDEN, &tasks)) && SUCCEEDED(tasks->get_Count(&count))) {
    for (LONG i = 1; i <= count; i++) {
      VARIANT index; VariantInit(&index);
      index.vt = VT_I4;
      index.lVal = i;
      IRegisteredTask* task = nullptr;
      BSTR name = nullptr;
      if (SUCCEEDED(tasks->get_Item(index, &task)) && SUCCEEDED(task->get_Name(&name))) {
        DWORD pid = LaunchTaskPid(name);
        if (pid && !HostAlive(pid) && SUCCEEDED(folder->DeleteTask(name, 0))) stale++;
      }
      if (name) SysFreeString(name);
      if (task) task->Release();
    }
  }
  if (tasks) tasks->Release();
  folder->Release();
  service->Release();
  if (own || stale) Log("launch tasks deleted own=%d stale=%d", own, stale);
}

// Set when logoff was requested before Windows finished signing the user into the new child
// WinStation (WTSLogoffSession returns ERROR_ACCESS_DENIED while SYSTEM still owns it).
bool g_logoffPending = false;

bool LogoffOwnedChild(ULONG child, DWORD* errorOut = nullptr) {
  if (WTSLogoffSession(WTS_CURRENT_SERVER_HANDLE, child, FALSE)) {
    g_logoffPending = false;
    RecordChild(g_recordedChild, g_recordedLogon, true);
    return true;
  }
  DWORD err = GetLastError();
  if (errorOut) *errorOut = err;
  if (err == ERROR_ACCESS_DENIED && !ChildHasSignedInUser(child)) {
    g_logoffPending = true;
    RecordChild(g_recordedChild, g_recordedLogon, true);
    HRESULT hr = DisconnectRdp();
    Log("logoff deferred while child session=%lu finishes pre-logon disconnect hr=0x%08X", child, hr);
    return true;
  }
  return false;
}

void SettleDeferredLogoff(bool finalAttempt) {
  if (!g_logoffPending) return;
  ULONG child = 0;
  if (!ChildSession(&child)) {
    g_logoffPending = false;
    ForgetChild();
    Log("deferred logoff: child session ended");
    return;
  }
  if (!OwnChild(child)) {
    g_logoffPending = false;
    Log("deferred logoff skipped: child session=%lu is not this host's", child);
    return;
  }
  if (!finalAttempt && !ChildHasSignedInUser(child)) return;
  if (WTSLogoffSession(WTS_CURRENT_SERVER_HANDLE, child, FALSE)) {
    g_logoffPending = false;
    RecordChild(g_recordedChild, g_recordedLogon, true);
    Log("deferred logoff session=%lu ok=1", child);
    return;
  }
  if (finalAttempt) {
    DWORD err = GetLastError();
    g_logoffPending = false;
    RecordChild(g_recordedChild, g_recordedLogon, true);
    if (err == ERROR_ACCESS_DENIED && !ChildHasSignedInUser(child))
      Log("deferred logoff: pre-logon session=%lu tearing down (err=%lu)", child, err);
    else
      Log("deferred logoff session=%lu ok=0 err=%lu", child, err);
  }
}

void Teardown() {
  SettleDeferredLogoff(true);
  CloseFramePipe();
  if (g_framePipeEvent) { CloseHandle(g_framePipeEvent); g_framePipeEvent = nullptr; }
  // Before the tasks are deleted: launches younger than kLaunchCheckMs are checked now.
  RunLaunchChecks();
  DeleteLaunchTasks();
  DropChildMarker();
  if (g_ipo) { g_ipo->InPlaceDeactivate(); g_ipo->Release(); g_ipo = nullptr; }
  if (g_rdp) { g_rdp->Release(); g_rdp = nullptr; }
  if (g_ole) { g_ole->Close(OLECLOSE_NOSAVE); g_ole->SetClientSite(nullptr); g_ole->Release(); g_ole = nullptr; }
  Log("teardown done");
}

void BeginQuit(int code) {
  if (g_quitting) return;
  g_quitting = true;
  g_exitCode = code;
  g_quitAt = GetTickCount();
  CloseHandle(CreateThread(nullptr, 0, Watchdog, nullptr, 0, nullptr));
  // Disconnect first: destroying the window while connected hangs mstscax.
  HRESULT hr = DisconnectRdp();
  Log("quit code=%d disconnect hr=0x%08X", code, hr);
}

std::string StateFields() {
  long connected = GetLong(g_rdp, L"Connected");
  ULONG child = 0;
  ChildSession(&child);
  char b[160];
  sprintf_s(b, "connected=%ld\tchild=%lu\treason=%ld\ttakeover=%d", connected, child,
            GetLong(g_rdp, L"ExtendedDisconnectReason"), g_takeover ? 1 : 0);
  std::string out = b;
  if (!g_authState.empty()) out += "\tauth=" + g_authState;
  return out;
}

void Poll() {
  if (g_quitting) {
    SettleDeferredLogoff(false);
    long connected = GetLong(g_rdp, L"Connected");
    if (connected <= 0 || GetTickCount() - g_quitAt > kQuitDisconnectWaitMs) {
      KillTimer(g_wnd, kPollTimer);
      Teardown();
      DestroyWindow(g_wnd);
    }
    return;
  }
  long connected = GetLong(g_rdp, L"Connected");
  if (connected == 0) g_disconnecting = false;
  if (connected != 1) {
    CloseFramePipe();
    g_lastFrameSource = nullptr;
  }
  ULONG child = 0;
  ChildSession(&child);
  TrackChild(connected, child);
  SettleDeferredLogoff(false);
  CheckStartup(child);
  if (connected == 1 && child > 0) {
    g_authState.clear();
    g_credBrokerTicks = 0;
    g_sawConnecting = false;
  } else if (g_authState.empty()) {
    // Applies both to initial connects (child == 0) and reconnects of an existing child session
    // (child > 0): once connected == 1 && child > 0 succeeded, g_sawConnecting was cleared, so a
    // normal disconnect does not trip this branch until Connect() runs again.
    if (connected == 2) {
      g_sawConnecting = true;
      if (HasNewCredBroker()) {
        if (++g_credBrokerTicks >= 2) {
          // CredentialUIBroker.exe is session-wide (another app such as browser WebAuthn or
          // Outlook may also open it during a 60s connect), so never delete stored credentials
          // from this signal alone; abort with auth=required (still permanent / no auto-retry)
          // and clear stored credentials only when our own mstscax control disconnects below.
          g_authState = "required";
          Log("credentials prompt detected (CredentialUIBroker) saved=%d; kept saved credentials",
              g_usedSavedCreds ? 1 : 0);
        }
      } else {
        g_credBrokerTicks = 0;
      }
    } else if (connected == 0 && g_sawConnecting) {
      g_sawConnecting = false;
      long reason = GetLong(g_rdp, L"ExtendedDisconnectReason");
      // Single-strike circuit breaker: never keep a stored password that failed to sign in,
      // so automatic or subsequent runs cannot trigger an AD account lockout.
      if (g_usedSavedCreds && reason != 1 && reason != 2 && reason != 5 && reason != 11 && reason != 12) {
        bool cleared = ClearSavedCredentialsIfUnchanged(g_usedCredWritten, g_usedCredDigest);
        g_authState = "rejected";
        Log("credentials rejected on connect reason=%ld; saved credentials %s",
            reason, cleared ? "cleared" : "kept (updated meanwhile)");
      } else if (!g_usedSavedCreds && (reason == 10 || reason == 768)) {
        g_authState = "required";
        Log("credentials required on connect reason=%ld", reason);
      }
    }
  }
  if (connected != g_lastConnected || child != g_lastChild || g_authState != g_lastAuthState) {
    g_lastConnected = connected;
    g_lastChild = child;
    g_lastAuthState = g_authState;
    Log("state %s", StateFields().c_str());
    PipeWrite("0\tevent\tstate\t" + StateFields());
  }
}

// ---------- launching into the child session ----------

// Quotes one argument for CommandLineToArgvW / the MSVC runtime parser.
std::wstring QuoteArg(const std::wstring& v) {
  if (!v.empty() && v.find_first_of(L" \t\n\v\"") == std::wstring::npos) return v;
  std::wstring out = L"\"";
  size_t backslashes = 0;
  for (wchar_t c : v) {
    if (c == L'\\') { backslashes++; continue; }
    if (c == L'"') out.append(backslashes * 2 + 1, L'\\');
    else out.append(backslashes, L'\\');
    out.push_back(c);
    backslashes = 0;
  }
  out.append(backslashes * 2, L'\\');
  out.push_back(L'"');
  return out;
}

std::wstring SelfPath() {
  std::wstring path(MAX_PATH, L'\0');
  for (;;) {
    DWORD n = GetModuleFileNameW(nullptr, path.data(), (DWORD)path.size());
    if (n == 0) return {};
    if (n < path.size()) { path.resize(n); return path; }
    path.resize(path.size() * 2);
  }
}

std::wstring FileName(const std::wstring& path) {
  size_t slash = path.find_last_of(L"\\/");
  return slash == std::wstring::npos ? path : path.substr(slash + 1);
}

bool EndsWithInsensitive(const std::wstring& s, const wchar_t* suffix) {
  size_t n = wcslen(suffix);
  return s.size() >= n && _wcsicmp(s.c_str() + s.size() - n, suffix) == 0;
}

std::wstring ProcessImage(DWORD pid) {
  HANDLE p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!p) return {};
  wchar_t image[MAX_PATH * 2];
  DWORD size = ARRAYSIZE(image);
  std::wstring result = QueryFullProcessImageNameW(p, 0, image, &size) ? std::wstring(image, size) : L"";
  CloseHandle(p);
  return result;
}

// %WINDIR%\SystemApps\ of the system (not a per-user Windows directory), or empty if unknown.
const std::wstring& SystemAppsDir() {
  static const std::wstring dir = [] {
    wchar_t windows[MAX_PATH];
    UINT n = GetSystemWindowsDirectoryW(windows, ARRAYSIZE(windows));
    if (n == 0 || n >= ARRAYSIZE(windows)) return std::wstring();
    std::wstring result(windows, n);
    if (result.back() != L'\\') result += L'\\';
    return result + L"SystemApps\\";
  }();
  return dir;
}

// The shell titles such an error box with the full path of the component it could not start.
bool IsShellComponentPath(const std::wstring& title) {
  if (EndsWithInsensitive(title, L"\\CrossDeviceResume.exe")) return true;
  const std::wstring& apps = SystemAppsDir();
  return !apps.empty() && title.size() > apps.size() && !_wcsnicmp(title.c_str(), apps.c_str(), apps.size()) &&
         EndsWithInsensitive(title, L".exe");
}

// Only the shell's error box whose title is one of its own components (see IsShellComponentPath)
// is answered. sihost.exe owns it on current Windows 11 builds; explorer.exe is kept for older builds.
BOOL CALLBACK CloseStartupError(HWND h, LPARAM) {
  wchar_t cls[16];
  if (!IsWindowVisible(h) || !GetClassNameW(h, cls, ARRAYSIZE(cls)) || wcscmp(cls, L"#32770")) return TRUE;
  wchar_t title[MAX_PATH * 2];
  int n = GetWindowTextW(h, title, ARRAYSIZE(title));
  if (n <= 0) return TRUE;
  std::wstring path(title, n);
  if (!IsShellComponentPath(path)) return TRUE;
  DWORD pid = 0;
  GetWindowThreadProcessId(h, &pid);
  std::wstring image = ProcessImage(pid);
  if (!EndsWithInsensitive(image, L"\\sihost.exe") && !EndsWithInsensitive(image, L"\\explorer.exe")) return TRUE;
  // Its only button is OK; IDOK closes both MessageBox and TaskDialog boxes.
  PostMessageW(h, WM_COMMAND, MAKEWPARAM(IDOK, BN_CLICKED), 0);
  Log("spawn: closed startup error box of pid=%lu for %s", pid, Narrow(path.substr(path.rfind(L'\\') + 1)).c_str());
  return TRUE;
}

// The leaf certificate of a file's valid Authenticode signature, or null. Caller frees it.
PCCERT_CONTEXT VerifiedSigner(const std::wstring& path) {
  WINTRUST_FILE_INFO file{sizeof file};
  file.pcwszFilePath = path.c_str();
  WINTRUST_DATA data{sizeof data};
  data.dwUIChoice = WTD_UI_NONE;
  data.fdwRevocationChecks = WTD_REVOKE_NONE;
  data.dwUnionChoice = WTD_CHOICE_FILE;
  data.pFile = &file;
  data.dwStateAction = WTD_STATEACTION_VERIFY;
  data.dwProvFlags = WTD_CACHE_ONLY_URL_RETRIEVAL;
  GUID action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
  PCCERT_CONTEXT cert = nullptr;
  if (WinVerifyTrust((HWND)INVALID_HANDLE_VALUE, &action, &data) == ERROR_SUCCESS) {
    CRYPT_PROVIDER_DATA* prov = WTHelperProvDataFromStateData(data.hWVTStateData);
    CRYPT_PROVIDER_SGNR* signer = prov ? WTHelperGetProvSignerFromChain(prov, 0, FALSE, 0) : nullptr;
    CRYPT_PROVIDER_CERT* leaf = signer ? WTHelperGetProvCertFromChain(signer, 0) : nullptr;
    if (leaf && leaf->pCert) cert = CertDuplicateCertificateContext(leaf->pCert);
  }
  data.dwStateAction = WTD_STATEACTION_CLOSE;
  WinVerifyTrust((HWND)INVALID_HANDLE_VALUE, &action, &data);
  return cert;
}

// A signed host only starts executables signed by the same subject, so the signed binary cannot
// be borrowed to launch arbitrary programs hidden. An unsigned (local) build carries no trust.
bool SpawnTargetAllowed(const std::wstring& target) {
  PCCERT_CONTEXT self = VerifiedSigner(SelfPath());
  if (!self) return true;
  PCCERT_CONTEXT other = VerifiedSigner(target);
  bool same = other && CertCompareCertificateName(X509_ASN_ENCODING, &self->pCertInfo->Subject, &other->pCertInfo->Subject);
  if (other) CertFreeCertificateContext(other);
  CertFreeCertificateContext(self);
  return same;
}

// Strips inherited CUA_* overrides (matching daemon.ts) and enables panic backtraces in driver.log.
void PrepareDriverEnvironment() {
  LPWCH block = GetEnvironmentStringsW();
  if (block) {
    std::vector<std::wstring> drop;
    for (const wchar_t* p = block; *p; p += wcslen(p) + 1) {
      if (p[0] == L'=' || _wcsnicmp(p, L"CUA_", 4) != 0) continue;
      const wchar_t* eq = wcschr(p, L'=');
      if (eq && eq > p) drop.emplace_back(p, (size_t)(eq - p));
    }
    FreeEnvironmentStringsW(block);
    for (const std::wstring& name : drop) SetEnvironmentVariableW(name.c_str(), nullptr);
  }
  SetEnvironmentVariableW(L"CUA_TELEMETRY_ENABLED", L"0");
  SetEnvironmentVariableW(L"RUST_BACKTRACE", L"1");
}

HANDLE OpenDriverLog(DWORD session) {
  if (g_opt.driverLog.empty()) return INVALID_HANDLE_VALUE;
  WIN32_FILE_ATTRIBUTE_DATA attr{};
  if (GetFileAttributesExW(g_opt.driverLog.c_str(), GetFileExInfoStandard, &attr) &&
      (attr.nFileSizeHigh > 0 || attr.nFileSizeLow >= kMaxDriverLogBytes)) {
    std::wstring prev = EndsWithInsensitive(g_opt.driverLog, L".log")
                            ? g_opt.driverLog.substr(0, g_opt.driverLog.size() - 4) + L".prev.log"
                            : g_opt.driverLog + L".prev";
    MoveFileExW(g_opt.driverLog.c_str(), prev.c_str(), MOVEFILE_REPLACE_EXISTING);
  }
  SECURITY_ATTRIBUTES sa{sizeof sa, nullptr, TRUE};
  HANDLE h = CreateFileW(g_opt.driverLog.c_str(), FILE_APPEND_DATA,
                         FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, &sa, OPEN_ALWAYS,
                         FILE_ATTRIBUTE_NORMAL, nullptr);
  if (h == INVALID_HANDLE_VALUE) return INVALID_HANDLE_VALUE;
  SYSTEMTIME t;
  GetLocalTime(&t);
  char header[160];
  int n = sprintf_s(header, "\r\n=== spawn session=%lu trampoline=%lu at %04d-%02d-%02d %02d:%02d:%02d.%03d ===\r\n",
                    session, GetCurrentProcessId(), t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond,
                    t.wMilliseconds);
  DWORD written = 0;
  if (n > 0) WriteFile(h, header, (DWORD)n, &written, nullptr);
  return h;
}

std::wstring FramePipeName(DWORD hostPid, ULONG childSession) {
  wchar_t buf[128];
  swprintf_s(buf, L"%s%lu-%lu", kFramePipePrefix, hostPid, childSession);
  return buf;
}

std::wstring FrameMutexName(DWORD hostPid, ULONG childSession) {
  wchar_t buf[128];
  swprintf_s(buf, L"%s%lu-%lu", kFrameMutexPrefix, hostPid, childSession);
  return buf;
}

bool ParseFramePipeTail(const std::wstring& pipe, DWORD* hostPid, ULONG* childSession) {
  const size_t prefixLen = wcslen(kFramePipePrefix);
  if (pipe.size() <= prefixLen || pipe.size() > 120 || pipe.rfind(kFramePipePrefix, 0) != 0) return false;
  const wchar_t* s = pipe.c_str() + prefixLen;
  if (!IsDigit(s[0])) return false;
  wchar_t* end = nullptr;
  unsigned long pid = wcstoul(s, &end, 10);
  if (!pid || !end || *end != L'-' || !IsDigit(end[1])) return false;
  unsigned long sess = wcstoul(end + 1, &end, 10);
  if (!sess || !end || *end != L'\0') return false;
  if (hostPid) *hostPid = (DWORD)pid;
  if (childSession) *childSession = (ULONG)sess;
  return true;
}

bool ValidFramePipe(const std::wstring& pipe) { return ParseFramePipeTail(pipe, nullptr, nullptr); }

struct FrameServerContext {
  std::wstring pipeName;
  DWORD hostPid = 0;
  HANDLE stopEvent = nullptr;
};
DWORD WINAPI FrameServerThread(LPVOID param);

// Runs inside the child session (see the file header). argv[first] is the executable.
int SpawnHidden(int argc, LPWSTR* argv, int first, const std::wstring& framePipe, DWORD hostPid) {
  // Logged before the signature checks, which can take long: a task that ran leaves this line.
  DWORD self = 0;
  ProcessIdToSessionId(GetCurrentProcessId(), &self);
  Log("spawn: begin session=%lu", self);
  DWORD checkStart = GetTickCount();
  if (!SpawnTargetAllowed(argv[first])) {
    Log("spawn: refused a target not signed by the host's signer check_ms=%lu", GetTickCount() - checkStart);
    return 13;
  }
  DWORD checkMs = GetTickCount() - checkStart;
  Log("spawn: verified session=%lu check_ms=%lu", self, checkMs);
  PrepareDriverEnvironment();
  std::wstring cmd = QuoteArg(argv[first]);
  for (int i = first + 1; i < argc; i++) cmd += L" " + QuoteArg(argv[i]);
  SECURITY_ATTRIBUTES sa{sizeof sa, nullptr, TRUE};
  HANDLE logOut = OpenDriverLog(self);
  HANDLE nulIn = logOut != INVALID_HANDLE_VALUE
                     ? CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, 0, nullptr)
                     : INVALID_HANDLE_VALUE;
  STARTUPINFOEXW six{};
  six.StartupInfo.cb = sizeof(STARTUPINFOW);
  std::vector<BYTE> attrBuf;
  LPPROC_THREAD_ATTRIBUTE_LIST attrList = nullptr;
  bool initializedAttr = false;
  HANDLE inherited[2] = {nulIn, logOut};
  BOOL inheritHandles = FALSE;
  DWORD extraFlags = 0;
  if (logOut != INVALID_HANDLE_VALUE && nulIn != INVALID_HANDLE_VALUE) {
    SIZE_T listSize = 0;
    InitializeProcThreadAttributeList(nullptr, 1, 0, &listSize);
    if (listSize > 0) {
      attrBuf.resize(listSize);
      attrList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attrBuf.data());
      if (InitializeProcThreadAttributeList(attrList, 1, 0, &listSize)) {
        initializedAttr = true;
        if (UpdateProcThreadAttribute(attrList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited, sizeof inherited,
                                      nullptr, nullptr)) {
          six.StartupInfo.cb = sizeof six;
          six.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
          six.StartupInfo.hStdInput = nulIn;
          six.StartupInfo.hStdOutput = logOut;
          six.StartupInfo.hStdError = logOut;
          six.lpAttributeList = attrList;
          inheritHandles = TRUE;
          extraFlags = EXTENDED_STARTUPINFO_PRESENT;
        }
      }
    }
  }
  PROCESS_INFORMATION pi{};
  DWORD createStart = GetTickCount();
  // Leave the task engine's job when allowed so the executable outlives this trampoline.
  BOOL ok = CreateProcessW(argv[first], cmd.data(), nullptr, nullptr, inheritHandles,
                           CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB | extraFlags, nullptr, nullptr,
                           &six.StartupInfo, &pi);
  if (!ok && GetLastError() == ERROR_ACCESS_DENIED)
    ok = CreateProcessW(argv[first], cmd.data(), nullptr, nullptr, inheritHandles, CREATE_NO_WINDOW | extraFlags,
                        nullptr, nullptr, &six.StartupInfo, &pi);
  DWORD createErr = ok ? 0 : GetLastError();
  DWORD createMs = GetTickCount() - createStart;
  if (initializedAttr) DeleteProcThreadAttributeList(attrList);
  if (nulIn != INVALID_HANDLE_VALUE) CloseHandle(nulIn);
  if (logOut != INVALID_HANDLE_VALUE) CloseHandle(logOut);
  if (!ok) {
    Log("spawn: CreateProcess failed %lu create_ms=%lu", createErr, createMs);
    return 9;
  }
  DWORD startedAt = GetTickCount();
  DWORD session = 0;
  ProcessIdToSessionId(pi.dwProcessId, &session);
  Log("spawn: started pid=%lu session=%lu check_ms=%lu create_ms=%lu", pi.dwProcessId, session, checkMs, createMs);
  CloseHandle(pi.hThread);
  // Applied only after CreateProcessW so the launched target starts with an untouched process
  // state while this trampoline captures unscaled child-session pixels for frame fallback.
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  FrameServerContext frameCtx{framePipe, hostPid, nullptr};
  HANDLE frameThread = nullptr;
  if (!framePipe.empty() && hostPid) {
    frameCtx.stopEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (frameCtx.stopEvent)
      frameThread = CreateThread(nullptr, 0, FrameServerThread, &frameCtx, 0, nullptr);
  }
  bool exited = false;
  for (DWORD start = GetTickCount(); GetTickCount() - start < kSpawnWatchMs;) {
    EnumWindows(CloseStartupError, 0);
    if (WaitForSingleObject(pi.hProcess, 250) == WAIT_OBJECT_0) {
      exited = true;
      break;
    }
  }
  if (!exited) WaitForSingleObject(pi.hProcess, INFINITE);
  DWORD exitCode = 0;
  GetExitCodeProcess(pi.hProcess, &exitCode);
  CloseHandle(pi.hProcess);
  if (frameThread) {
    SetEvent(frameCtx.stopEvent);
    WaitForSingleObject(frameThread, INFINITE);
    CloseHandle(frameThread);
  }
  if (frameCtx.stopEvent) CloseHandle(frameCtx.stopEvent);
  Log("spawn: exited pid=%lu session=%lu code=0x%08lX lifetime_ms=%lu", pi.dwProcessId, session,
      (unsigned long)exitCode, GetTickCount() - startedAt);
  return 0;
}

std::wstring CurrentAccountName() {
  HANDLE token = nullptr;
  std::wstring result;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return result;
  BYTE buffer[256];
  DWORD size = 0;
  if (GetTokenInformation(token, TokenUser, buffer, sizeof buffer, &size)) {
    wchar_t name[256], domain[256];
    DWORD nameLen = 256, domainLen = 256;
    SID_NAME_USE use;
    if (LookupAccountSidW(nullptr, reinterpret_cast<TOKEN_USER*>(buffer)->User.Sid, name, &nameLen, domain, &domainLen, &use))
      result = std::wstring(domain) + L"\\" + name;
  }
  CloseHandle(token);
  return result;
}

// Starts this host executable in the child session through a transient hidden Task Scheduler task
// (RunEx with TASK_RUN_USE_SESSION_ID), with the user's interactive token and no elevation.
HRESULT ScheduleInSession(ULONG session, const std::wstring& hostArgs, const std::wstring& cwd,
                          const std::wstring& checkTarget, bool waitStart) {
  ITaskService* service = nullptr;
  ITaskFolder* folder = nullptr;
  ITaskDefinition* def = nullptr;
  IRegisteredTask* task = nullptr;
  IRunningTask* running = nullptr;
  static LONG counter = 0;
  wchar_t suffix[32];
  swprintf_s(suffix, L" %lu-%ld", GetCurrentProcessId(), InterlockedIncrement(&counter));
  const std::wstring name = g_opt.title + suffix;
  BSTR bname = SysAllocString(name.c_str());
  VARIANT empty; VariantInit(&empty);
  const char* step = "create";
  HRESULT hr = ConnectTaskFolder(&service, &folder, &step);
  do {
    if (FAILED(hr)) break;
    step = "new";
    if (FAILED(hr = service->NewTask(0, &def))) break;
    step = "principal";

    IPrincipal* principal = nullptr;
    if (SUCCEEDED(hr = def->get_Principal(&principal))) {
      BSTR user = SysAllocString(CurrentAccountName().c_str());
      hr = principal->put_UserId(user);
      if (FAILED(hr)) Log("put_UserId hr=0x%08X user=%s", hr, Narrow(CurrentAccountName()).c_str());
      SysFreeString(user);
      principal->put_LogonType(TASK_LOGON_INTERACTIVE_TOKEN);
      principal->put_RunLevel(TASK_RUNLEVEL_LUA);
      principal->Release();
    }
    if (FAILED(hr)) break;
    step = "settings";
    ITaskSettings* settings = nullptr;
    if (SUCCEEDED(hr = def->get_Settings(&settings))) {
      BSTR unlimited = SysAllocString(L"PT0S");
      settings->put_Hidden(VARIANT_TRUE);
      settings->put_ExecutionTimeLimit(unlimited);
      settings->put_DisallowStartIfOnBatteries(VARIANT_FALSE);
      settings->put_StopIfGoingOnBatteries(VARIANT_FALSE);
      settings->put_MultipleInstances(TASK_INSTANCES_PARALLEL);
      SysFreeString(unlimited);
      settings->Release();
    }
    if (FAILED(hr)) break;
    step = "action";
    IActionCollection* actions = nullptr;
    IAction* action = nullptr;
    IExecAction* exec = nullptr;
    if (SUCCEEDED(hr = def->get_Actions(&actions)) && SUCCEEDED(hr = actions->Create(TASK_ACTION_EXEC, &action)) &&
        SUCCEEDED(hr = action->QueryInterface(IID_IExecAction, (void**)&exec))) {
      std::wstring self = SelfPath();
      BSTR p = SysAllocString(self.c_str()), a = SysAllocString(hostArgs.c_str()), w = SysAllocString(cwd.c_str());
      exec->put_Path(p);
      exec->put_Arguments(a);
      if (!cwd.empty()) exec->put_WorkingDirectory(w);
      SysFreeString(p); SysFreeString(a); SysFreeString(w);
    }
    if (exec) exec->Release();
    if (action) action->Release();
    if (actions) actions->Release();
    if (FAILED(hr)) break;

    step = "register";
    if (FAILED(hr = folder->RegisterTaskDefinition(bname, def, TASK_CREATE_OR_UPDATE, empty, empty, TASK_LOGON_INTERACTIVE_TOKEN,
                                                   empty, &task)))
      break;
    step = "run";
    if (FAILED(hr = task->RunEx(empty, TASK_RUN_USE_SESSION_ID, (LONG)session, nullptr, &running))) break;
    if (waitStart) {
      // Right after the child logon the instance reads UNKNOWN or QUEUED until the engine starts
      // the action. The task stays registered (see g_launchTasks), so a queued instance still starts
      // late; the caller proves it through the driver PID file and session-of.
      TASK_STATE state = TASK_STATE_UNKNOWN;
      bool gone = false;
      for (int i = 0; i < 50; i++) {
        running->Refresh();
        if (FAILED(running->get_State(&state))) { gone = true; break; }
        if (state != TASK_STATE_QUEUED && state != TASK_STATE_UNKNOWN) break;
        Sleep(100);
      }
      // While the child logon is still finishing, RunEx can also accept the run and then drop the
      // instance without starting it: it vanishes and the task still reads "has not run". It never
      // starts later, so this is reported like the E_INVALIDARG case and the caller retries.
      LONG last = 0;
      if (gone && SUCCEEDED(task->get_LastTaskResult(&last)) && last == SCHED_S_TASK_HAS_NOT_RUN) {
        Log("launch dropped session=%lu", session);
        hr = kLaunchDropped;
        break;
      }
      Log("launch session=%lu state=%d", session, (int)state);
    } else {
      Log("schedule helper session=%lu", session);
    }
  } while (false);
  if (FAILED(hr)) Log("launch failed step=%s hr=0x%08X", step, hr);
  if (folder && task) {
    if (SUCCEEDED(hr)) {
      g_launchTasks.push_back(name);
      if (!checkTarget.empty()) {
        g_launchChecks.push_back({name, checkTarget, session, GetTickCount()});
        if (g_wnd) SetTimer(g_wnd, kLaunchCheckTimer, kLaunchCheckMs, nullptr);
      }
    } else {
      folder->DeleteTask(bname, 0);
    }
  }
  if (running) running->Release();
  if (task) task->Release();
  if (def) def->Release();
  if (folder) folder->Release();
  if (service) service->Release();
  SysFreeString(bname);
  return hr;
}

HRESULT LaunchInSession(ULONG session, const std::wstring& exe, const std::wstring& args, const std::wstring& cwd) {
  std::wstring driverLog = g_opt.stateDir.empty() ? L"" : g_opt.stateDir + L"\\driver.log";
  std::wstring framePipe = FramePipeName(GetCurrentProcessId(), session);
  std::wstring trampoline = (g_opt.log.empty() ? L"" : L"--log " + QuoteArg(g_opt.log) + L" ") +
                            (driverLog.empty() ? L"" : L"--driver-log " + QuoteArg(driverLog) + L" ") +
                            L"--frame-pipe " + QuoteArg(framePipe) + L" --host-pid " +
                            std::to_wstring(GetCurrentProcessId()) + L" --spawn-hidden " + QuoteArg(exe) +
                            (args.empty() ? L"" : L" " + args);
  return ScheduleInSession(session, trampoline, cwd, FileName(exe), true);
}

// Non-blocking fallback when no --spawn-hidden trampoline is currently serving the child frame
// pipe (e.g. before the first driver launch or after a retired driver exited).
void StartFrameServer(ULONG session) {
  std::wstring framePipe = FramePipeName(GetCurrentProcessId(), session);
  std::wstring helperArgs = (g_opt.log.empty() ? L"" : L"--log " + QuoteArg(g_opt.log) + L" ") +
                            L"--frame-pipe " + QuoteArg(framePipe) + L" --host-pid " +
                            std::to_wstring(GetCurrentProcessId()) + L" --frame-server";
  ScheduleInSession(session, helperArgs, L"", L"", false);
}

// PIDs of the processes with this file name in the session, other than this process, or "none".
std::string PidsInSession(const std::wstring& image, ULONG session) {
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE) return "unknown";
  std::string pids;
  PROCESSENTRY32W entry{sizeof entry};
  for (BOOL more = Process32FirstW(snap, &entry); more; more = Process32NextW(snap, &entry)) {
    DWORD in = 0;
    if (entry.th32ProcessID == GetCurrentProcessId() || _wcsicmp(entry.szExeFile, image.c_str()) ||
        !ProcessIdToSessionId(entry.th32ProcessID, &in) || in != session)
      continue;
    pids += (pids.empty() ? "" : ",") + std::to_string(entry.th32ProcessID);
  }
  CloseHandle(snap);
  return pids.empty() ? "none" : pids;
}

// Diagnostics only, nothing is changed: logs for each pending launch the state and last result of
// its task and the trampoline (this executable) and target processes in the child session. With the trampoline's own "spawn:" lines this tells apart a task that never ran,
// a trampoline still checking signatures, a trampoline that cannot log and a target that exited.
void RunLaunchChecks() {
  if (g_launchChecks.empty()) return;
  ITaskService* service = nullptr;
  ITaskFolder* folder = nullptr;
  ConnectTaskFolder(&service, &folder);
  const std::wstring trampoline = FileName(SelfPath());
  for (const LaunchCheck& check : g_launchChecks) {
    char task[96];
    strcpy_s(task, folder ? "task=missing" : "task=unavailable");
    BSTR name = SysAllocString(check.task.c_str());
    IRegisteredTask* registered = nullptr;
    if (folder && SUCCEEDED(folder->GetTask(name, &registered))) {
      TASK_STATE state = TASK_STATE_UNKNOWN;
      LONG last = 0;
      registered->get_State(&state);
      registered->get_LastTaskResult(&last);
      sprintf_s(task, "task_state=%d last=0x%08lX", (int)state, (unsigned long)last);
      registered->Release();
    }
    SysFreeString(name);
    Log("launch check session=%lu after_ms=%lu %s trampoline=%s target=%s", check.session, GetTickCount() - check.at,
        task, PidsInSession(trampoline, check.session).c_str(), PidsInSession(check.target, check.session).c_str());
  }
  g_launchChecks.clear();
  if (folder) folder->Release();
  if (service) service->Release();
}

// ---------- frame capture ----------

std::string Base64(const BYTE* data, size_t size) {
  static const char table[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  out.reserve((size + 2) / 3 * 4);
  for (size_t i = 0; i < size; i += 3) {
    unsigned v = (unsigned)data[i] << 16 | (i + 1 < size ? (unsigned)data[i + 1] << 8 : 0) | (i + 2 < size ? data[i + 2] : 0);
    out.push_back(table[v >> 18 & 63]);
    out.push_back(table[v >> 12 & 63]);
    out.push_back(i + 1 < size ? table[v >> 6 & 63] : '=');
    out.push_back(i + 2 < size ? table[v & 63] : '=');
  }
  return out;
}

// Rejects an unpainted all-black DIB, and optionally an all-white background-erase surface
// (offscreen PrintWindow on Windows 10 mstscax). Step 97 is coprime to common widths (1280,
// 1920, 3840) and samples ~10k pixels across top, middle and taskbar rows of a 1280x800 frame.
bool HasPaintedPixels(const std::vector<BYTE>& pixels, bool rejectAllWhite) {
  if (pixels.size() < 4) return false;
  bool nonBlack = false;
  bool nonWhite = false;
  for (size_t i = 0; i + 2 < pixels.size(); i += 4 * 97) {
    BYTE b = pixels[i], g = pixels[i + 1], r = pixels[i + 2];
    if (b || g || r) nonBlack = true;
    if (b != 0xFF || g != 0xFF || r != 0xFF) nonWhite = true;
    if (nonBlack && (!rejectAllWhite || nonWhite)) return true;
  }
  return false;
}

bool CaptureWindowSurface(HWND src, int* width, int* height, std::vector<BYTE>* pixels) {
  RECT rc;
  if (!src || !GetClientRect(src, &rc) || rc.right <= 0 || rc.bottom <= 0) return false;
  int w = rc.right, h = rc.bottom;
  BITMAPINFO bi{};
  bi.bmiHeader.biSize = sizeof bi.bmiHeader;
  bi.bmiHeader.biWidth = w;
  bi.bmiHeader.biHeight = -h;
  bi.bmiHeader.biPlanes = 1;
  bi.bmiHeader.biBitCount = 32;
  bi.bmiHeader.biCompression = BI_RGB;
  void* bits = nullptr;
  HDC screen = GetDC(nullptr);
  HDC mem = screen ? CreateCompatibleDC(screen) : nullptr;
  HBITMAP dib = screen ? CreateDIBSection(screen, &bi, DIB_RGB_COLORS, &bits, nullptr, 0) : nullptr;
  if (screen) ReleaseDC(nullptr, screen);
  bool ok = false;
  if (mem && dib && bits) {
    HGDIOBJ old = SelectObject(mem, dib);
    ok = PrintWindow(src, mem, PW_CLIENTONLY | PW_RENDERFULLCONTENT) != FALSE;
    SelectObject(mem, old);
    GdiFlush();
    if (ok) {
      const BYTE* p = static_cast<const BYTE*>(bits);
      pixels->assign(p, p + (size_t)w * h * 4);
      ok = HasPaintedPixels(*pixels, true);
    }
  }
  if (dib) DeleteObject(dib);
  if (mem) DeleteDC(mem);
  if (ok) {
    *width = w;
    *height = h;
  }
  return ok;
}

// Reads the RDP window's pixels into a top-down 32bpp buffer. Prefers the top-level host window
// (which owns the DWM redirection surface) and falls back to the ActiveX child control; returns
// false when neither has painted non-blank content.
bool CaptureControl(int* width, int* height, std::vector<BYTE>* pixels) {
  if (g_wnd && CaptureWindowSurface(g_wnd, width, height, pixels)) return true;
  if (g_ax && g_ax != g_wnd && CaptureWindowSurface(g_ax, width, height, pixels)) return true;
  return false;
}

// Captures the interactive desktop of the child session directly via BitBlt, bypassing offscreen
// PrintWindow limitations on the parent host window.
bool CaptureChildDesktop(int* width, int* height, std::vector<BYTE>* pixels) {
  HDC screen = GetDC(nullptr);
  if (!screen) return false;
  int w = GetDeviceCaps(screen, DESKTOPHORZRES);
  int h = GetDeviceCaps(screen, DESKTOPVERTRES);
  if (w <= 0 || h <= 0) {
    w = GetSystemMetrics(SM_CXSCREEN);
    h = GetSystemMetrics(SM_CYSCREEN);
  }
  if (w <= 0 || h <= 0) {
    ReleaseDC(nullptr, screen);
    return false;
  }
  BITMAPINFO bi{};
  bi.bmiHeader.biSize = sizeof bi.bmiHeader;
  bi.bmiHeader.biWidth = w;
  bi.bmiHeader.biHeight = -h;
  bi.bmiHeader.biPlanes = 1;
  bi.bmiHeader.biBitCount = 32;
  bi.bmiHeader.biCompression = BI_RGB;
  void* bits = nullptr;
  HDC mem = CreateCompatibleDC(screen);
  HBITMAP dib = CreateDIBSection(screen, &bi, DIB_RGB_COLORS, &bits, nullptr, 0);
  bool ok = false;
  if (mem && dib && bits) {
    HGDIOBJ old = SelectObject(mem, dib);
    ok = BitBlt(mem, 0, 0, w, h, screen, 0, 0, SRCCOPY | CAPTUREBLT) != FALSE ||
         BitBlt(mem, 0, 0, w, h, screen, 0, 0, SRCCOPY) != FALSE;
    SelectObject(mem, old);
    GdiFlush();
    if (ok) {
      const BYTE* p = static_cast<const BYTE*>(bits);
      pixels->assign(p, p + (size_t)w * h * 4);
      ok = HasPaintedPixels(*pixels, false);
    }
  }
  if (dib) DeleteObject(dib);
  if (mem) DeleteDC(mem);
  ReleaseDC(nullptr, screen);
  if (ok) {
    *width = w;
    *height = h;
  }
  return ok;
}

HRESULT EncodeJpeg(const std::vector<BYTE>& pixels, int w, int h, UINT maxEdge, UINT* outW, UINT* outH, std::string* out) {
  using Microsoft::WRL::ComPtr;
  ComPtr<IWICImagingFactory> factory;
  HRESULT hr = CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory));
  ComPtr<IWICBitmap> bitmap;
  if (SUCCEEDED(hr))
    hr = factory->CreateBitmapFromMemory(w, h, GUID_WICPixelFormat32bppBGR, w * 4, (UINT)pixels.size(),
                                         const_cast<BYTE*>(pixels.data()), &bitmap);
  UINT ow = w, oh = h;
  if (ow > maxEdge || oh > maxEdge) {
    if (ow >= oh) { oh = max(1u, oh * maxEdge / ow); ow = maxEdge; } else { ow = max(1u, ow * maxEdge / oh); oh = maxEdge; }
  }
  ComPtr<IWICBitmapScaler> scaler;
  if (SUCCEEDED(hr)) hr = factory->CreateBitmapScaler(&scaler);
  if (SUCCEEDED(hr)) hr = scaler->Initialize(bitmap.Get(), ow, oh, WICBitmapInterpolationModeFant);
  ComPtr<IWICFormatConverter> converter;
  if (SUCCEEDED(hr)) hr = factory->CreateFormatConverter(&converter);
  if (SUCCEEDED(hr))
    hr = converter->Initialize(scaler.Get(), GUID_WICPixelFormat24bppBGR, WICBitmapDitherTypeNone, nullptr, 0,
                               WICBitmapPaletteTypeCustom);
  ComPtr<IStream> stream;
  if (SUCCEEDED(hr)) hr = CreateStreamOnHGlobal(nullptr, TRUE, &stream);
  ComPtr<IWICBitmapEncoder> encoder;
  if (SUCCEEDED(hr)) hr = factory->CreateEncoder(GUID_ContainerFormatJpeg, nullptr, &encoder);
  if (SUCCEEDED(hr)) hr = encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache);
  ComPtr<IWICBitmapFrameEncode> frame;
  ComPtr<IPropertyBag2> props;
  if (SUCCEEDED(hr)) hr = encoder->CreateNewFrame(&frame, &props);
  if (SUCCEEDED(hr)) {
    PROPBAG2 option{};
    option.pstrName = const_cast<LPOLESTR>(L"ImageQuality");
    VARIANT quality;
    VariantInit(&quality);
    quality.vt = VT_R4;
    quality.fltVal = 0.8f;
    props->Write(1, &option, &quality);
    hr = frame->Initialize(props.Get());
  }
  if (SUCCEEDED(hr)) hr = frame->SetSize(ow, oh);
  WICPixelFormatGUID format = GUID_WICPixelFormat24bppBGR;
  if (SUCCEEDED(hr)) hr = frame->SetPixelFormat(&format);
  if (SUCCEEDED(hr)) hr = frame->WriteSource(converter.Get(), nullptr);
  if (SUCCEEDED(hr)) hr = frame->Commit();
  if (SUCCEEDED(hr)) hr = encoder->Commit();
  HGLOBAL global = nullptr;
  ULARGE_INTEGER size{};
  LARGE_INTEGER zero{};
  if (SUCCEEDED(hr)) hr = stream->Seek(zero, STREAM_SEEK_CUR, &size);
  if (SUCCEEDED(hr)) hr = GetHGlobalFromStream(stream.Get(), &global);
  if (SUCCEEDED(hr)) {
    const BYTE* data = static_cast<const BYTE*>(GlobalLock(global));
    if (!data) return E_FAIL;
    *out = Base64(data, (size_t)size.QuadPart);
    GlobalUnlock(global);
    *outW = ow;
    *outH = oh;
  }
  return hr;
}

// Waits for `ioEvent` to complete while watching `stopEvent` and `hostProc` (or polling
// HostAlive when `hostProc` could not be opened), without cancelling pending pipe I/O until an
// actual stop condition occurs.
bool WaitFrameServerIo(HANDLE pipe, OVERLAPPED* ov, HANDLE stopEvent, HANDLE hostProc, DWORD hostPid,
                       DWORD deadlineMs, DWORD* transferred) {
  *transferred = 0;
  DWORD start = GetTickCount();
  for (;;) {
    HANDLE handles[3] = {ov->hEvent, nullptr, nullptr};
    DWORD count = 1;
    if (stopEvent) handles[count++] = stopEvent;
    if (hostProc) handles[count++] = hostProc;
    DWORD slice = hostProc ? INFINITE : 1000u;
    if (deadlineMs != INFINITE) {
      DWORD elapsed = GetTickCount() - start;
      if (elapsed >= deadlineMs) {
        CancelIoEx(pipe, ov);
        GetOverlappedResult(pipe, ov, transferred, TRUE);
        return false;
      }
      DWORD left = deadlineMs - elapsed;
      if (slice > left) slice = left;
    }
    DWORD wait = WaitForMultipleObjects(count, handles, FALSE, slice);
    if (wait == WAIT_OBJECT_0) return GetOverlappedResult(pipe, ov, transferred, FALSE) != FALSE;
    if (wait == WAIT_TIMEOUT && !hostProc && HostAlive(hostPid) && deadlineMs == INFINITE) continue;
    CancelIoEx(pipe, ov);
    GetOverlappedResult(pipe, ov, transferred, TRUE);
    return false;
  }
}

bool WritePipeAll(HANDLE pipe, OVERLAPPED* ov, const std::string& data, DWORD timeoutMs, HANDLE stopEvent) {
  size_t offset = 0;
  DWORD start = GetTickCount();
  while (offset < data.size()) {
    DWORD elapsed = GetTickCount() - start;
    if (elapsed >= timeoutMs) return false;
    DWORD chunk = data.size() - offset > 256 * 1024 ? 256u * 1024u : (DWORD)(data.size() - offset);
    ResetEvent(ov->hEvent);
    DWORD written = 0;
    BOOL ok = WriteFile(pipe, data.data() + offset, chunk, &written, ov);
    if (!ok) {
      if (GetLastError() != ERROR_IO_PENDING || !WaitOverlappedIo(pipe, ov, timeoutMs - elapsed, stopEvent, &written))
        return false;
    }
    if (!written) return false;
    offset += written;
  }
  return true;
}

DWORD WINAPI FrameServerThread(LPVOID param) {
  const FrameServerContext* ctx = static_cast<const FrameServerContext*>(param);
  DWORD selfSession = 0;
  DWORD pipeHost = 0;
  ULONG pipeSession = 0;
  if (!ctx || !ParseFramePipeTail(ctx->pipeName, &pipeHost, &pipeSession) || pipeHost != ctx->hostPid ||
      !ProcessIdToSessionId(GetCurrentProcessId(), &selfSession) || selfSession != pipeSession) {
    return 0;
  }
  HANDLE hostProc = OpenProcess(SYNCHRONIZE, FALSE, ctx->hostPid);
  if (!hostProc && !HostAlive(ctx->hostPid)) return 0;

  HANDLE mutex = CreateMutexW(nullptr, FALSE, FrameMutexName(ctx->hostPid, pipeSession).c_str());
  if (!mutex) {
    if (hostProc) CloseHandle(hostProc);
    return 0;
  }
  bool ownsMutex = false;
  for (;;) {
    HANDLE waits[3] = {mutex, nullptr, nullptr};
    DWORD count = 1;
    if (ctx->stopEvent) waits[count++] = ctx->stopEvent;
    if (hostProc) waits[count++] = hostProc;
    DWORD w = WaitForMultipleObjects(count, waits, FALSE, hostProc ? INFINITE : 1000u);
    if (w == WAIT_OBJECT_0 || w == WAIT_ABANDONED_0) { ownsMutex = true; break; }
    if (w == WAIT_TIMEOUT && !hostProc && HostAlive(ctx->hostPid)) continue;
    break;
  }
  if (!ownsMutex) {
    CloseHandle(mutex);
    if (hostProc) CloseHandle(hostProc);
    return 0;
  }

  HRESULT hrCom = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  HANDLE ioEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  HANDLE pipe = ioEvent ? CreateUserPipeServer(ctx->pipeName, 256 * 1024, 4096) : INVALID_HANDLE_VALUE;
  if (pipe == INVALID_HANDLE_VALUE) {
    Log("frame server: pipe create failed err=%lu", GetLastError());
  } else {
    Log("frame server: ready session=%lu host=%lu", selfSession, ctx->hostPid);
    DWORD startedAt = GetTickCount();
    OVERLAPPED ov{};
    ov.hEvent = ioEvent;
    for (;;) {
      if ((ctx->stopEvent && WaitForSingleObject(ctx->stopEvent, 0) == WAIT_OBJECT_0) ||
          (hostProc ? WaitForSingleObject(hostProc, 0) == WAIT_OBJECT_0 : !HostAlive(ctx->hostPid))) {
        break;
      }
      ResetEvent(ioEvent);
      DWORD ignored = 0;
      BOOL connected = ConnectNamedPipe(pipe, &ov);
      if (!connected) {
        DWORD err = GetLastError();
        if (err == ERROR_PIPE_CONNECTED) connected = TRUE;
        else if (err == ERROR_IO_PENDING)
          connected = WaitFrameServerIo(pipe, &ov, ctx->stopEvent, hostProc, ctx->hostPid, INFINITE, &ignored);
      }
      if (!connected) break;
      ULONG clientPid = 0;
      if (!GetNamedPipeClientProcessId(pipe, &clientPid) || clientPid != ctx->hostPid) {
        Log("frame server: rejected client pid=%lu expected=%lu", clientPid, ctx->hostPid);
        DisconnectNamedPipe(pipe);
        continue;
      }
      std::string pending;
      char buf[128];
      for (;;) {
        ResetEvent(ioEvent);
        DWORD readBytes = 0;
        DWORD deadline = pending.empty() ? INFINITE : kFramePipeIoMs;
        BOOL ok = ReadFile(pipe, buf, sizeof buf, &readBytes, &ov);
        if (!ok) {
          if (GetLastError() != ERROR_IO_PENDING ||
              !WaitFrameServerIo(pipe, &ov, ctx->stopEvent, hostProc, ctx->hostPid, deadline, &readBytes))
            break;
        }
        if (!readBytes) break;
        pending.append(buf, readBytes);
        if (pending.size() > 1024) break;
        size_t nl = pending.find('\n');
        if (nl == std::string::npos) continue;
        std::string req = pending.substr(0, nl);
        pending.erase(0, nl + 1);
        if (!req.empty() && req.back() == '\r') req.pop_back();
        unsigned long maxEdge = strtoul(req.c_str(), nullptr, 10);
        std::string resp;
        if (maxEdge < 64 || maxEdge > 3840) {
          resp = "err\tbad_request\n";
        } else {
          if (GetTickCount() - startedAt < kSpawnWatchMs) EnumWindows(CloseStartupError, 0);
          int cw = 0, ch = 0;
          std::vector<BYTE> pixels;
          if (!CaptureChildDesktop(&cw, &ch, &pixels)) {
            resp = "unavailable\n";
          } else {
            UINT ow = 0, oh = 0;
            std::string jpeg;
            HRESULT hr = EncodeJpeg(pixels, cw, ch, (UINT)maxEdge, &ow, &oh, &jpeg);
            if (FAILED(hr)) {
              resp = "err\t" + Hex(hr) + "\n";
            } else {
              char hdr[64];
              sprintf_s(hdr, "ok\t%u\t%u\t", ow, oh);
              resp.reserve(strlen(hdr) + jpeg.size() + 1);
              resp.append(hdr);
              resp.append(jpeg);
              resp.push_back('\n');
            }
          }
        }
        if (!WritePipeAll(pipe, &ov, resp, kFramePipeIoMs, ctx->stopEvent)) break;
      }
      DisconnectNamedPipe(pipe);
    }
    CloseHandle(pipe);
  }
  if (ioEvent) CloseHandle(ioEvent);
  if (SUCCEEDED(hrCom)) CoUninitialize();
  ReleaseMutex(mutex);
  CloseHandle(mutex);
  if (hostProc) CloseHandle(hostProc);
  return 0;
}

int RunStandaloneFrameServer(const std::wstring& framePipe, DWORD hostPid) {
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  HANDLE stopEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  if (!stopEvent) return 9;
  FrameServerContext ctx{framePipe, hostPid, stopEvent};
  FrameServerThread(&ctx);
  CloseHandle(stopEvent);
  return 0;
}

bool EnsureFramePipeConnected(ULONG child) {
  if (g_framePipe != INVALID_HANDLE_VALUE && g_framePipeChild != child) CloseFramePipe();
  if (g_framePipe != INVALID_HANDLE_VALUE) return true;
  if (!g_framePipeEvent) {
    g_framePipeEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!g_framePipeEvent) return false;
  }
  std::wstring pipeName = FramePipeName(GetCurrentProcessId(), child);
  DWORD flags = SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION | FILE_FLAG_OVERLAPPED;
  HANDLE pipe = CreateFileW(pipeName.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, flags, nullptr);
  if (pipe == INVALID_HANDLE_VALUE && GetLastError() == ERROR_PIPE_BUSY) {
    if (WaitNamedPipeW(pipeName.c_str(), kFramePipeConnectMs))
      pipe = CreateFileW(pipeName.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, flags, nullptr);
  }
  if (pipe == INVALID_HANDLE_VALUE) {
    DWORD now = GetTickCount();
    if (g_frameServerChild != child || now - g_frameServerAt >= kFrameServerRetryMs) {
      g_frameServerChild = child;
      g_frameServerAt = now;
      StartFrameServer(child);
    }
    return false;
  }
  ULONG serverPid = 0;
  DWORD serverSession = 0;
  if (!GetNamedPipeServerProcessId(pipe, &serverPid) || !ProcessIdToSessionId(serverPid, &serverSession) ||
      serverSession != child) {
    Log("frame pipe rejected server pid=%lu session=%lu expected=%lu", serverPid, serverSession, child);
    CloseHandle(pipe);
    return false;
  }
  g_framePipe = pipe;
  g_framePipeChild = child;
  return true;
}

bool RequestChildFrameOnce(UINT maxEdge, UINT* outW, UINT* outH, std::string* outData, bool* transportFailed) {
  *transportFailed = false;
  OVERLAPPED ov{};
  ov.hEvent = g_framePipeEvent;
  std::string req = std::to_string(maxEdge) + "\n";
  if (!WritePipeAll(g_framePipe, &ov, req, kFramePipeIoMs, nullptr)) {
    *transportFailed = true;
    return false;
  }
  std::string line;
  std::vector<char> buf(64 * 1024);
  DWORD start = GetTickCount();
  for (;;) {
    DWORD elapsed = GetTickCount() - start;
    if (elapsed >= kFramePipeIoMs) { *transportFailed = true; return false; }
    ResetEvent(ov.hEvent);
    DWORD readBytes = 0;
    BOOL ok = ReadFile(g_framePipe, buf.data(), (DWORD)buf.size(), &readBytes, &ov);
    if (!ok) {
      if (GetLastError() != ERROR_IO_PENDING || !WaitOverlappedIo(g_framePipe, &ov, kFramePipeIoMs - elapsed, nullptr, &readBytes)) {
        *transportFailed = true;
        return false;
      }
    }
    if (!readBytes) { *transportFailed = true; return false; }
    line.append(buf.data(), readBytes);
    if (line.size() > 16 * 1024 * 1024) { *transportFailed = true; return false; }
    size_t nl = line.find('\n');
    if (nl != std::string::npos) {
      line.resize(nl);
      if (!line.empty() && line.back() == '\r') line.pop_back();
      break;
    }
  }
  if (line == "unavailable") return false;
  if (line.rfind("ok\t", 0) != 0) { *transportFailed = true; return false; }
  size_t t1 = line.find('\t', 3);
  size_t t2 = t1 == std::string::npos ? std::string::npos : line.find('\t', t1 + 1);
  if (t2 == std::string::npos || t2 + 1 >= line.size()) { *transportFailed = true; return false; }
  unsigned long w = strtoul(line.c_str() + 3, nullptr, 10);
  unsigned long h = strtoul(line.c_str() + t1 + 1, nullptr, 10);
  if (!w || !h) { *transportFailed = true; return false; }
  *outW = (UINT)w;
  *outH = (UINT)h;
  *outData = line.substr(t2 + 1);
  return true;
}

bool CaptureFromChildSession(ULONG child, UINT maxEdge, UINT* outW, UINT* outH, std::string* outData) {
  bool hadCachedPipe = g_framePipe != INVALID_HANDLE_VALUE && g_framePipeChild == child;
  if (!EnsureFramePipeConnected(child)) return false;
  bool transportFailed = false;
  if (RequestChildFrameOnce(maxEdge, outW, outH, outData, &transportFailed)) return true;
  if (!transportFailed) return false;
  CloseFramePipe();
  if (!hadCachedPipe || !EnsureFramePipeConnected(child)) return false;
  if (RequestChildFrameOnce(maxEdge, outW, outH, outData, &transportFailed)) return true;
  if (transportFailed) CloseFramePipe();
  return false;
}

void NoteFrameSource(const char* source, UINT w, UINT h) {
  if (g_lastFrameSource == source) return;
  g_lastFrameSource = source;
  Log("frame source=%s size=%ux%u", source, w, h);
}

// ---------- request dispatch ----------

void Handle(const std::string& line) {
  std::vector<std::string> f = Split(line);
  const std::string& id = f[0];
  if (id.empty() || id == "0" || f.size() < 2) { Fail(id.empty() ? "?" : id, "bad_request", "malformed request"); return; }
  const std::string& cmd = f[1];
  if (g_quitting && cmd != "status") { Fail(id, "quitting", "host is shutting down"); return; }
  if (cmd == "hello") {
    char b[64];
    sprintf_s(b, "protocol=%d\tpid=%lu", kProtocolVersion, GetCurrentProcessId());
    Reply(id, b);
  } else if (cmd == "status") {
    Reply(id, StateFields());
  } else if (cmd == "connect") {
    if (!g_authState.empty()) {
      Fail(id, g_authState == "rejected" ? "shadow_credentials_rejected" : "shadow_credentials_required",
           "authentication failed");
      return;
    }
    // Connected: 0 disconnected, 1 connected, 2 connecting. Connect again throws DISP_E_EXCEPTION.
    long connected = GetLong(g_rdp, L"Connected");
    if (g_connectCalling || connected == 1 || connected == 2) { Reply(id); return; }
    // A reconnect must not attach to a child session another product created after this
    // host's own child ended; with no child at all, the one this connect creates is recorded.
    ULONG child = 0;
    if (ChildSession(&child)) {
      if (!OwnChild(child)) { Fail(id, "child_session_foreign", "another child session exists"); return; }
      g_logoffPending = false;
      if (g_loggingOff) RecordChild(g_recordedChild, g_recordedLogon, false);
    } else {
      g_logoffPending = false;
      g_loggingOff = false;
      g_mayRecord = true;
    }
    HRESULT hr = Connect();
    if (!g_authState.empty()) {
      Fail(id, g_authState == "rejected" ? "shadow_credentials_rejected" : "shadow_credentials_required",
           "authentication failed");
    } else {
      SUCCEEDED(hr) ? Reply(id) : Fail(id, "connect_failed", Hex(hr));
    }
  } else if (cmd == "disconnect") {
    CloseFramePipe();
    HRESULT hr = DisconnectRdp();
    SUCCEEDED(hr) ? Reply(id) : Fail(id, "disconnect_failed", Hex(hr));
  } else if (cmd == "takeover") {
    Place(true);
    Reply(id);
  } else if (cmd == "release") {
    Place(false);
    Reply(id);
  } else if (cmd == "frame") {
    unsigned long maxEdge = f.size() > 2 ? strtoul(f[2].c_str(), nullptr, 10) : 0;
    if (maxEdge < 64 || maxEdge > 3840) { Fail(id, "bad_request", "frame needs a max edge of 64..3840"); return; }
    if (GetLong(g_rdp, L"Connected") != 1) { Fail(id, "not_connected", "child session is not connected"); return; }
    int w = 0, h = 0;
    std::vector<BYTE> pixels;
    if (CaptureControl(&w, &h, &pixels)) {
      UINT ow = 0, oh = 0;
      std::string data;
      HRESULT hr = EncodeJpeg(pixels, w, h, (UINT)maxEdge, &ow, &oh, &data);
      if (FAILED(hr)) { Fail(id, "frame_failed", Hex(hr)); return; }
      NoteFrameSource("control", ow, oh);
      char b[96];
      sprintf_s(b, "mime=image/jpeg\twidth=%u\theight=%u\ttakeover=%d\tdata=", ow, oh, g_takeover ? 1 : 0);
      Reply(id, b + data);
      return;
    }
    UINT ow = 0, oh = 0;
    std::string data;
    ULONG child = 0;
    if (ChildSession(&child) && OwnChild(child) && CaptureFromChildSession(child, (UINT)maxEdge, &ow, &oh, &data)) {
      NoteFrameSource("child_pipe", ow, oh);
      char b[96];
      sprintf_s(b, "mime=image/jpeg\twidth=%u\theight=%u\ttakeover=%d\tdata=", ow, oh, g_takeover ? 1 : 0);
      Reply(id, b + data);
      return;
    }
    Fail(id, "frame_unavailable", "the child desktop has not rendered");
  } else if (cmd == "launch") {
    // launch TAB <exe> TAB <args> TAB <cwd>
    ULONG child = 0;
    if (f.size() < 3 || f[2].empty()) { Fail(id, "bad_request", "missing executable"); return; }
    std::wstring exe = Widen(f[2]);
    // The trampoline checks this again; checking here reports it instead of a silent exit 13.
    if (!SpawnTargetAllowed(exe)) { Fail(id, "untrusted_target", "executable is not signed by the host's signer"); return; }
    if (GetLong(g_rdp, L"Connected") != 1 || !ChildSession(&child)) { Fail(id, "not_connected", "child session is not connected"); return; }
    if (!OwnChild(child)) { Fail(id, "not_owned", "child session was not created by this host"); return; }
    HRESULT hr = LaunchInSession(child, exe, f.size() > 3 ? Widen(f[3]) : L"", f.size() > 4 ? Widen(f[4]) : L"");
    if (SUCCEEDED(hr)) { char b[32]; sprintf_s(b, "session=%lu", child); Reply(id, b); }
    // RunEx rejects a child session whose logon is still in progress; the caller retries.
    else if (hr == E_INVALIDARG || hr == kLaunchDropped) {
      Fail(id, "session_not_ready", ChildHasSignedInUser(child) ? Hex(hr) : "unauthenticated: " + Hex(hr));
    }
    else Fail(id, "launch_failed", Hex(hr));
  } else if (cmd == "session-of") {
    DWORD session = 0;
    unsigned long pid = f.size() > 2 ? strtoul(f[2].c_str(), nullptr, 10) : 0;
    if (!pid || !ProcessIdToSessionId(pid, &session)) { Fail(id, "not_found", "process not found"); return; }
    std::string image = Narrow(FileName(ProcessImage(pid)));
    if (image.find_first_of("\t\r\n") != std::string::npos) image.clear();
    char b[32];
    sprintf_s(b, "session=%lu", session);
    Reply(id, image.empty() ? std::string(b) : std::string(b) + "\timage=" + image);
  } else if (cmd == "logoff") {
    CloseFramePipe();
    ULONG child = 0;
    if (!ChildSession(&child)) { ForgetChild(); Reply(id, "session=0"); return; }
    if (!OwnChild(child)) { Fail(id, "not_owned", "child session was not created by this host"); return; }
    DWORD err = 0;
    bool ok = LogoffOwnedChild(child, &err);
    char b[32];
    sprintf_s(b, "session=%lu", child);
    ok ? Reply(id, b) : Fail(id, "logoff_failed", Hex(HRESULT_FROM_WIN32(err)));
  } else if (cmd == "quit") {
    Reply(id);
    BeginQuit(0);
  } else {
    Fail(id, "unknown_command", cmd);
  }
}

constexpr DWORD kStyle = WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN;
constexpr wchar_t kHostMutex[] = L"Local\\MiniMaxShadowDesktopHost";
constexpr DWORD kExStyle = WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW;

// Child pixels map 1:1 when they fit the work area; otherwise the largest aspect-preserving fit.
SIZE ClientSize(const RECT& work) {
  long w = g_opt.width, h = g_opt.height;
  long maxW = (work.right - work.left) * 9 / 10, maxH = (work.bottom - work.top) * 9 / 10;
  if (w > maxW || h > maxH) {
    if (w * maxH > h * maxW) { h = h * maxW / w; w = maxW; } else { w = w * maxH / h; h = maxH; }
  }
  return {w, h};
}

SIZE FrameSize(SIZE client, UINT dpi) {
  RECT r = {0, 0, client.cx, client.cy};
  AdjustWindowRectExForDpi(&r, kStyle, FALSE, kExStyle, dpi);
  return {r.right - r.left, r.bottom - r.top};
}

LRESULT CALLBACK WndProc(HWND h, UINT m, WPARAM w, LPARAM l) {
  switch (m) {
    case WM_TIMER:
      if (w == kLaunchCheckTimer) {
        KillTimer(h, kLaunchCheckTimer);
        RunLaunchChecks();
      } else {
        Poll();
      }
      return 0;
    case WM_APP_REQUEST: {
      std::string* line = reinterpret_cast<std::string*>(l);
      Handle(*line);
      delete line;
      return 0;
    }
    case WM_APP_QUIT:
      // The parent always logs the child session off before quit. When it vanished instead
      // (crash, kill), nobody would end the disconnected child session and its apps.
      if (l && !g_quitting) {
        ULONG child = 0;
        if (ChildSession(&child) && OwnChild(child)) {
          bool ok = LogoffOwnedChild(child);
          Log("orphan logoff session=%lu ok=%d", child, ok ? 1 : 0);
        } else if (child) {
          Log("orphan logoff skipped: child session=%lu is not this host's", child);
        }
      }
      BeginQuit((int)w);
      return 0;
    case WM_SIZE:
      if (g_ipo) { RECT r; GetClientRect(h, &r); g_ipo->SetObjectRects(&r, &r); }
      return 0;
    case WM_DPICHANGED: {
      // Keep the child at the same physical size; only the window frame follows the new DPI.
      const RECT* to = reinterpret_cast<const RECT*>(l);
      RECT c;
      GetClientRect(h, &c);
      SIZE f = FrameSize({c.right - c.left, c.bottom - c.top}, HIWORD(w));
      if (g_takeover) {
        SetWindowPos(h, nullptr, to->left, to->top, f.cx, f.cy, SWP_NOZORDER | SWP_NOACTIVATE);
      } else {
        // The suggested rect may lie on a visible monitor; stay beyond the new virtual screen.
        SetWindowPos(h, nullptr, 0, 0, f.cx, f.cy, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
        if (!g_quitting) Place(false);
      }
      return 0;
    }
    case WM_DISPLAYCHANGE:
      // A new monitor or resolution can extend the virtual screen over the offscreen position.
      if (!g_takeover && !g_quitting) Place(false);
      return 0;
    case WM_CLOSE:
      // Closing the takeover window returns it offscreen instead of ending the session.
      if (!g_quitting) { Place(false); PipeWrite("0\tevent\treleased"); return 0; }
      break;
    case WM_DESTROY:
      KillTimer(h, kPollTimer);
      KillTimer(h, kLaunchCheckTimer);
      PostQuitMessage(0);
      return 0;
  }
  return DefWindowProcW(h, m, w, l);
}

// A title is shown in the taskbar and names Task Scheduler tasks: keep it short, recognizable as
// ours and free of characters a task name cannot hold.
bool ValidTitle(const std::wstring& title) {
  if (title.size() <= wcslen(kTitlePrefix) || title.size() > 64 || title.rfind(kTitlePrefix, 0) != 0) return false;
  for (wchar_t c : title)
    if (c < 0x20 || wcschr(L"\\/:*?\"<>|", c)) return false;
  return true;
}

bool ParseOptions() {
  int argc = 0;
  LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  if (!argv) return false;
  for (int i = 1; i < argc; i++) {
    std::wstring a = argv[i];
    auto next = [&](std::wstring* out) { if (i + 1 >= argc) return false; *out = argv[++i]; return true; };
    std::wstring v;
    if (a == L"--pipe" && next(&v)) g_opt.pipe = v;
    else if (a == L"--log" && next(&v)) g_opt.log = v;
    else if (a == L"--state-dir" && next(&v)) g_opt.stateDir = v;
    else if (a == L"--parent-pid" && next(&v)) g_opt.parentPid = wcstoul(v.c_str(), nullptr, 10);
    else if (a == L"--width" && next(&v)) g_opt.width = wcstol(v.c_str(), nullptr, 10);
    else if (a == L"--height" && next(&v)) g_opt.height = wcstol(v.c_str(), nullptr, 10);
    else if (a == L"--title" && next(&v)) g_opt.title = ValidTitle(v) ? v : kDefaultTitle;
    else if (a == L"--cred-target" && next(&v)) {
      if (!ValidCredTarget(v)) { LocalFree(argv); return false; }
      g_opt.credTarget = v;
    }
    else if (a == L"--restore-registry") g_opt.restoreRegistryOnly = true;
    else { LocalFree(argv); return false; }
  }
  LocalFree(argv);
  if (g_opt.stateDir.empty()) return false;
  if (g_opt.restoreRegistryOnly) return true;
  return g_opt.pipe.rfind(L"\\\\.\\pipe\\", 0) == 0 && g_opt.parentPid != 0 && g_opt.width >= 640 &&
         g_opt.width <= 7680 && g_opt.height >= 480 && g_opt.height <= 4320;
}

// This session's logon time and the time now, both from Remote Desktop Services.
bool SessionClock(ULONG64* logon, ULONG64* now) {
  WTSINFOW* info = nullptr;
  DWORD bytes = 0;
  if (!WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTSSessionInfo, (LPWSTR*)&info, &bytes) || !info)
    return false;
  *logon = (ULONG64)info->LogonTime.QuadPart;
  *now = (ULONG64)info->CurrentTime.QuadPart;
  WTSFreeMemory(info);
  return *logon && *now;
}

// Child sessions only reach a session that signed in after they were turned on; an earlier one
// gets a password prompt instead of the child session. The host that turned them on recorded
// when (EnableChildSessions), in the same clock as the logon time. Read-only.
bool SignedInBeforeEnable() {
  ULONG64 enabledAt = 0;
  DWORD size = sizeof enabledAt;
  if (RegGetValueW(HKEY_CURRENT_USER, kOwnerKey, kEnabledAtValue, RRF_RT_REG_QWORD, nullptr, &enabledAt, &size) != ERROR_SUCCESS)
    return false;
  ULONG64 logon = 0, now = 0;
  // Unknown: leave it to the connection, as without a record.
  if (!SessionClock(&logon, &now)) return false;
  Log("preflight logon=%llu childSessionsEnabledAt=%llu", logon, enabledAt);
  return logon <= enabledAt;
}

void RecordChildSessionsEnabled() {
  ULONG64 logon = 0, now = 0;
  LSTATUS st = SessionClock(&logon, &now)
                   ? RegSetKeyValueW(HKEY_CURRENT_USER, kOwnerKey, kEnabledAtValue, REG_QWORD, &now, sizeof now)
                   : ERROR_INVALID_DATA;
  Log("record child sessions enabled at=%llu st=%ld", now, st);
}

// "Allow remote connections to this computer" is off locally and Group Policy does not decide it.
// Preflight reports it as not turned on, and the elevated copy turns it on, so both read it here.
// An absent local value is left to the connection, as before this check existed.
bool RemoteConnectionsDeniedLocally() {
  return MachineDword(kTsPolicyKey, kDenyValue) != 0 && MachineDword(kTsKey, kDenyValue) > 0;
}

// Fast checks before touching the registry or starting RDP, so an unsupported machine falls back
// at once instead of waiting out the admission budget. Returns 0 or the exit code to report.
// `signIn` adds the check that this user signed in after child sessions were turned on; the
// elevated copy skips it, because its HKCU may belong to the administrator who approved UAC.
int Preflight(bool signIn) {
  DWORD product = 0;
  GetProductInfo(10, 0, 0, 0, &product);
  // Home (Core) editions have no Remote Desktop host, so no child sessions.
  if (product == 0x61 || product == 0x62 || product == 0x63 || product == 0x64 || product == 0x65) {
    Log("preflight edition=0x%lx unsupported", product);
    return 10;
  }
  // The child session is reached through the Remote Desktop host, so it also needs "Allow remote
  // connections to this computer" (fDenyTSConnections 0). Group Policy overrides the local value,
  // and only the organization's administrators can change it.
  long policyDeny = MachineDword(kTsPolicyKey, kDenyValue);
  long localDeny = MachineDword(kTsKey, kDenyValue);
  if (policyDeny > 0) {
    Log("preflight remote desktop turned off by policy");
    return 16;
  }
  bool denied = RemoteConnectionsDeniedLocally();
  BOOL enabled = FALSE;
  BOOL queried = WTSIsChildSessionsEnabled(&enabled);
  DWORD error = queried ? 0 : GetLastError();
  Log("preflight edition=0x%lx childSessions=%d queried=%d err=%lu fDenyTSConnections=%ld policy=%ld", product,
      enabled ? 1 : 0, queried ? 1 : 0, error, localDeny, policyDeny);
  if (!queried || !enabled || denied) return 11;
  if (signIn && SignedInBeforeEnable()) return 17;
  return 0;
}

bool Elevated() {
  HANDLE token = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return false;
  TOKEN_ELEVATION elevation{};
  DWORD size = 0;
  bool ok = GetTokenInformation(token, TokenElevation, &elevation, sizeof elevation, &size) && elevation.TokenIsElevated;
  CloseHandle(token);
  return ok;
}

// Machine-wide, from an elevated process only: child sessions and "Allow remote connections to
// this computer". No firewall rule: the host only connects to this computer. Returns 0 or 15.
int TurnOnChildSessions() {
  BOOL enabled = FALSE;
  if (!WTSIsChildSessionsEnabled(&enabled) || !enabled) {
    BOOL done = WTSEnableChildSessions(TRUE);
    Log("enable child sessions ok=%d err=%lu", done ? 1 : 0, done ? 0UL : GetLastError());
    if (!done) return 15;
  }
  // Preflight already returned 16 for a policy that turns it off; a policy that allows it wins.
  if (RemoteConnectionsDeniedLocally()) {
    DWORD allow = 0;
    LSTATUS st = RegSetKeyValueW(HKEY_LOCAL_MACHINE, kTsKey, kDenyValue, REG_DWORD, &allow, sizeof allow);
    Log("allow remote connections st=%ld", st);
    if (st != ERROR_SUCCESS) return 15;
  }
  return 0;
}

// One UAC prompt for the elevated copy. Returns its exit code, 14 when the user declined, or 15.
int RunElevatedCopy() {
  wchar_t self[MAX_PATH];
  DWORD length = GetModuleFileNameW(nullptr, self, MAX_PATH);
  if (!length || length >= MAX_PATH) return 15;
  CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
  SHELLEXECUTEINFOW info{sizeof info};
  info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI;
  info.lpVerb = L"runas";
  info.lpFile = self;
  info.lpParameters = L"--enable-child-sessions --elevated";
  info.nShow = SW_HIDE;
  if (!ShellExecuteExW(&info)) {
    DWORD error = GetLastError();
    Log("enable elevation failed err=%lu", error);
    return error == ERROR_CANCELLED ? 14 : 15;
  }
  if (!info.hProcess) return 15;
  WaitForSingleObject(info.hProcess, INFINITE);
  DWORD code = 15;
  GetExitCodeProcess(info.hProcess, &code);
  CloseHandle(info.hProcess);
  Log("enable elevated exit=%lu", code);
  return (int)code;
}

// --enable-child-sessions: the user's explicit "turn on the background desktop". Both settings
// are machine-wide (HKLM), so this relaunches the host once through UAC and the elevated copy
// does nothing but TurnOnChildSessions. Takes no other argument.
// Returns 0 enabled, 10 unsupported edition, 11 still disabled (may need a restart),
// 14 the user declined the UAC prompt, 15 could not enable, 16 Group Policy turns off Remote
// Desktop, 17 turned on but this user must sign out or restart first.
int EnableChildSessions(bool elevatedCopy) {
  if (elevatedCopy) {
    if (!Elevated()) return 15;  // UAC returned an unelevated token; never prompt again.
    if (int state = Preflight(false); state != 11) return state;
    int code = TurnOnChildSessions();
    return code ? code : Preflight(false);
  }
  if (int state = Preflight(true); state != 11) return state;
  BOOL before = FALSE;
  if (!WTSIsChildSessionsEnabled(&before)) before = FALSE;
  int code = Elevated() ? TurnOnChildSessions() : RunElevatedCopy();
  if (code) return code;
  // Only turning child sessions on needs a new sign-in; Remote Desktop connections apply at once.
  if (!before) RecordChildSessionsEnabled();
  // Re-read from this unelevated process: what the next host start will see.
  return Preflight(true);
}

}  // namespace

// Exit codes: 0 ok, 2 bad arguments, 3 watchdog, 4 already running, 5 rejected client,
//             6 registry, 7 pipe, 8 RDP control, 9 spawn, 10 unsupported edition,
//             11 child sessions not enabled, 12 a child session this host did not create exists,
//             13 (--spawn-hidden) target not signed by the host's signer,
//             14 (--enable-child-sessions) UAC declined, 15 (--enable-child-sessions) failed,
//             16 Group Policy turns off Remote Desktop connections,
//             17 child sessions were turned on after this user signed in: sign out or restart.
// Setup modes: --check-support returns the preflight result (0, 10, 11, 16 or 17) and nothing else;
//              --enable-child-sessions, see EnableChildSessions.
int WINAPI wWinMain(HINSTANCE inst, HINSTANCE, PWSTR, int) {
  // Load DLLs only from System32, never from the application directory or the working directory.
  SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32);
  {
    // Trampoline / helper modes: [--log <file>] [--driver-log <file>] [--frame-pipe <pipe> --host-pid <pid>]
    //   --spawn-hidden <exe> [args]... | --frame-server
    int argc = 0;
    LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (!argv) return 2;
    std::wstring framePipe;
    DWORD hostPid = 0;
    int i = 1;
    while (i + 1 < argc) {
      if (!wcscmp(argv[i], L"--log")) { g_opt.log = argv[i + 1]; i += 2; }
      else if (!wcscmp(argv[i], L"--driver-log")) { g_opt.driverLog = argv[i + 1]; i += 2; }
      else if (!wcscmp(argv[i], L"--cred-target")) {
        if (!ValidCredTarget(argv[i + 1])) { LocalFree(argv); return 2; }
        g_opt.credTarget = argv[i + 1];
        i += 2;
      }
      else if (!wcscmp(argv[i], L"--frame-pipe")) {
        if (!ValidFramePipe(argv[i + 1])) { LocalFree(argv); return 2; }
        framePipe = argv[i + 1];
        i += 2;
      }
      else if (!wcscmp(argv[i], L"--host-pid")) {
        if (!IsDigit(argv[i + 1][0])) { LocalFree(argv); return 2; }
        wchar_t* end = nullptr;
        unsigned long pid = wcstoul(argv[i + 1], &end, 10);
        if (!pid || !end || *end) { LocalFree(argv); return 2; }
        hostPid = (DWORD)pid;
        i += 2;
      }
      else break;
    }
    if (i < argc && !wcscmp(argv[i], L"--spawn-hidden")) {
      if (framePipe.empty() != (hostPid == 0)) { LocalFree(argv); return 2; }
      int code = i + 1 < argc && argv[i + 1][0] ? SpawnHidden(argc, argv, i + 1, framePipe, hostPid) : 2;
      LocalFree(argv);
      return code;
    }
    if (i + 1 == argc && !wcscmp(argv[i], L"--frame-server")) {
      int code = !framePipe.empty() && hostPid ? RunStandaloneFrameServer(framePipe, hostPid) : 2;
      LocalFree(argv);
      return code;
    }
    if (!framePipe.empty() || hostPid) {
      LocalFree(argv);
      return 2;
    }
    if (i + 1 == argc && !wcscmp(argv[i], L"--check-support")) {
      LocalFree(argv);
      return Preflight(true);
    }
    if (i + 1 == argc && !wcscmp(argv[i], L"--account-info")) {
      LocalFree(argv);
      return PrintAccountInfo();
    }
    if (i + 1 == argc && !wcscmp(argv[i], L"--save-credentials")) {
      LocalFree(argv);
      return SaveCredentialsFromStdin();
    }
    if (i + 1 == argc && !wcscmp(argv[i], L"--clear-credentials")) {
      LocalFree(argv);
      return ClearSavedCredentials() ? 0 : 15;
    }
    bool enable = i < argc && !wcscmp(argv[i], L"--enable-child-sessions");
    bool elevatedCopy = enable && i + 2 == argc && !wcscmp(argv[i + 1], L"--elevated");
    if (enable && (i + 1 == argc || elevatedCopy)) {
      LocalFree(argv);
      return EnableChildSessions(elevatedCopy);
    }
    LocalFree(argv);
    g_opt.log.clear();
    g_opt.driverLog.clear();
    g_opt.credTarget = kCredTargetPrefix;
  }
  if (!ParseOptions()) return 2;
  if (g_opt.restoreRegistryOnly) {
    // A running host owns the backup and the current value; never undo its setting. Holding the
    // host mutex for the whole restore also keeps a host from starting in between.
    HANDLE mutex = CreateMutexW(nullptr, TRUE, kHostMutex);
    if (!mutex) return 4;
    if (GetLastError() == ERROR_ALREADY_EXISTS) { CloseHandle(mutex); return 4; }
    bool suppress = RestoreSuppress();
    int code = RestoreStartup() && suppress ? 0 : 6;
    ReleaseMutex(mutex);
    CloseHandle(mutex);
    return code;
  }

  // One child session per user: one host per interactive session.
  HANDLE mutex = CreateMutexW(nullptr, TRUE, kHostMutex);
  if (!mutex || GetLastError() == ERROR_ALREADY_EXISTS) return 4;
  Log("start pipe=%s parent=%lu size=%ldx%ld", Narrow(g_opt.pipe).c_str(), g_opt.parentPid, g_opt.width, g_opt.height);
  if (int unsupported = Preflight(true)) return unsupported;
  if (ForeignChildSession()) return 12;

  HANDLE parent = OpenProcess(SYNCHRONIZE, FALSE, g_opt.parentPid);
  if (!parent) return 2;
  InitializeCriticalSection(&g_writeLock);
  g_writeEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  g_pipe = CreatePipeServer();
  if (g_pipe == INVALID_HANDLE_VALUE) { Log("pipe create failed %lu", GetLastError()); return 7; }
  if (!ApplySuppress()) { Log("registry apply failed"); return 6; }
  // Only a new child session logs on; a leftover child of this profile already ran its items.
  if (g_recordedChild) RestoreStartup();
  else if (!ApplyStartup()) Log("startup items not disabled; the child session runs them");

  // Without DPI awareness DWM bitmap-stretches the takeover window on scaled displays (blurry).
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  OleInitialize(nullptr);
  WNDCLASSEXW wc{sizeof wc};
  wc.lpfnWndProc = WndProc;
  wc.hInstance = inst;
  wc.lpszClassName = L"MiniMaxShadowDesktopHost";
  wc.hCursor = LoadCursor(nullptr, IDC_ARROW);
  RegisterClassExW(&wc);
  RECT work;
  SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0);
  UINT dpi = GetDpiForSystem();
  SIZE client = ClientSize(work);
  SIZE frame = FrameSize(client, dpi);
  int cx = frame.cx, cy = frame.cy;
  Log("window dpi=%u client=%ldx%ld", dpi, client.cx, client.cy);
  g_home = {work.left + (work.right - work.left - cx) / 2, work.top + (work.bottom - work.top - cy) / 2, 0, 0};
  int offX = GetSystemMetrics(SM_XVIRTUALSCREEN) + GetSystemMetrics(SM_CXVIRTUALSCREEN) + 200;
  g_wnd = CreateWindowExW(kExStyle, wc.lpszClassName, g_opt.title.c_str(), kStyle, offX, 200, cx, cy, nullptr, nullptr, inst, nullptr);
  int code = 0;
  if (!g_wnd) {
    code = 8;
  } else {
    Place(false);
    CloseHandle(CreateThread(nullptr, 0, ParentWatch, parent, 0, nullptr));
    CloseHandle(CreateThread(nullptr, 0, PipeThread, nullptr, 0, nullptr));
    if (!StartRdp()) { g_exitCode = 8; BeginQuit(8); }
    SetTimer(g_wnd, kPollTimer, 250, nullptr);
    MSG msg;
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) { TranslateMessage(&msg); DispatchMessageW(&msg); }
    code = g_exitCode;
  }
  if (g_ole) Teardown();
  OleUninitialize();
  RestoreStartup();
  RestoreSuppress();
  Log("exit code=%d", code);
  ExitProcess((UINT)code);
}
