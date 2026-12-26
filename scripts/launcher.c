// The program the Windows Start menu shortcut runs: `aecdo-launcher.exe "<aecdo.exe>" __app`.
// aecdo.exe is a console program, so started from the shortcut it gets a console window, and
// when Windows Terminal is the default terminal that window stays open even after aecdo lets go
// of it. This one is a GUI program (no console of its own) and starts the command after its own
// name with CREATE_NO_WINDOW, so aecdo gets a console that never has a window.
//
// No C runtime and no Windows SDK headers: scripts/make-launcher.sh builds it with clang and lld.

typedef unsigned short wchar;
typedef unsigned long DWORD;
typedef int BOOL;
typedef void *HANDLE;

typedef struct {
  DWORD cb;
  wchar *lpReserved, *lpDesktop, *lpTitle;
  DWORD dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
  unsigned short wShowWindow, cbReserved2;
  unsigned char *lpReserved2;
  HANDLE hStdInput, hStdOutput, hStdError;
} STARTUPINFOW;

typedef struct {
  HANDLE hProcess, hThread;
  DWORD dwProcessId, dwThreadId;
} PROCESS_INFORMATION;

__declspec(dllimport) wchar *__stdcall GetCommandLineW(void);
__declspec(dllimport) BOOL __stdcall CreateProcessW(const wchar *, wchar *, void *, void *, BOOL, DWORD, void *, const wchar *, STARTUPINFOW *, PROCESS_INFORMATION *);
__declspec(dllimport) BOOL __stdcall CloseHandle(HANDLE);
__declspec(dllimport) void __stdcall ExitProcess(unsigned);

#define CREATE_NO_WINDOW 0x08000000

void __stdcall start(void) {
  wchar *cmd = GetCommandLineW();
  if (*cmd == '"') {
    for (cmd++; *cmd && *cmd != '"'; cmd++) {}
    if (*cmd) cmd++;
  } else {
    while (*cmd && *cmd != ' ' && *cmd != '\t') cmd++;
  }
  while (*cmd == ' ' || *cmd == '\t') cmd++;

  STARTUPINFOW si;
  unsigned char *p = (unsigned char *)&si;
  for (unsigned i = 0; i < sizeof si; i++) ((volatile unsigned char *)p)[i] = 0;
  si.cb = sizeof si;
  PROCESS_INFORMATION pi;
  if (!*cmd || !CreateProcessW(0, cmd, 0, 0, 0, CREATE_NO_WINDOW, 0, 0, &si, &pi)) ExitProcess(1);
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  ExitProcess(0);
}
