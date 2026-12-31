// Arcode Testing Windows launcher (experimental).
//
// Double-click entry point for the testing build. Starts
// <tree>\electron\electron.exe with <tree>\desktop-pkg as the app directory
// against an isolated testing profile, so experiments (prompt queue, addon
// toggles, themes, sessions, reset/rotation state) never touch the normal
// Arcode profile. DevTools stay enabled and a separate CDP port is used so the
// normal dev instance on 9222 is never fought over.
//
// Layout: the exe sits either next to the app tree (repo root):
//   <exeDir>\app\electron\electron.exe  + <exeDir>\app\desktop-pkg
// or inside the app tree (next to arcode.exe):
//   <exeDir>\electron\electron.exe      + <exeDir>\desktop-pkg
//
// Environment overrides:
//   ARCODE_TESTING_PROFILE     profile root (default %LOCALAPPDATA%\ArcodeTesting)
//   ARCODE_TESTING_DEBUG_PORT  CDP port (default 9223)
//   ARCODE_TESTING_APP_DIR     explicit desktop-pkg directory
#define UNICODE
#define _UNICODE
#include <windows.h>
#include <wchar.h>
#include <stdlib.h>

#define PATH_CAP 4096

static void showError(const wchar_t *message) {
    MessageBoxW(NULL, message, L"Arcode Testing", MB_OK | MB_ICONERROR);
}

static BOOL exists(const wchar_t *path) {
    DWORD attrs = GetFileAttributesW(path);
    return attrs != INVALID_FILE_ATTRIBUTES && !(attrs & FILE_ATTRIBUTE_DIRECTORY);
}

static BOOL envNonEmpty(const wchar_t *name, wchar_t *out, DWORD cap) {
    DWORD n = GetEnvironmentVariableW(name, out, cap);
    return n > 0 && n < cap;
}

// Create every missing component of a directory path.
static BOOL makeDirs(const wchar_t *path) {
    wchar_t buf[PATH_CAP];
    size_t len = wcslen(path);
    if (len == 0 || len >= PATH_CAP) return FALSE;
    wmemcpy(buf, path, len + 1);
    for (size_t i = 1; i < len; i++) {
        if (buf[i] == L'\\' || buf[i] == L'/') {
            wchar_t saved = buf[i];
            buf[i] = L'\0';
            if (!(wcslen(buf) == 2 && buf[1] == L':')) {
                CreateDirectoryW(buf, NULL);
            }
            buf[i] = saved;
        }
    }
    if (!CreateDirectoryW(buf, NULL)) {
        DWORD err = GetLastError();
        if (err != ERROR_ALREADY_EXISTS) return FALSE;
    }
    return TRUE;
}

static const wchar_t *skipProgram(const wchar_t *cmd) {
    const wchar_t *p = cmd;
    while (*p == L' ' || *p == L'\t') p++;
    if (*p == L'"') {
        p++;
        while (*p && *p != L'"') p++;
        if (*p == L'"') p++;
    } else {
        while (*p && *p != L' ' && *p != L'\t') p++;
    }
    while (*p == L' ' || *p == L'\t') p++;
    return p;
}

int WINAPI WinMain(HINSTANCE hInstance, HINSTANCE hPrev, LPSTR cmdLine, int show) {
    (void)hInstance;
    (void)hPrev;
    (void)cmdLine;
    (void)show;

    wchar_t exe[PATH_CAP];
    DWORD n = GetModuleFileNameW(NULL, exe, PATH_CAP);
    if (n == 0 || n >= PATH_CAP) {
        showError(L"Arcode Testing: unable to locate the launcher.");
        return 1;
    }
    wchar_t *slash = wcsrchr(exe, L'\\');
    if (!slash) {
        showError(L"Arcode Testing: invalid launcher path.");
        return 1;
    }
    *slash = L'\0';

    // Locate the app tree: <exeDir>\app (repo root) or <exeDir> (inside app).
    wchar_t appRoot[PATH_CAP] = L"";
    wchar_t electron[PATH_CAP] = L"";
    wchar_t appDir[PATH_CAP] = L"";
    wchar_t probe[PATH_CAP];
    wchar_t overrideDir[PATH_CAP];

    if (envNonEmpty(L"ARCODE_TESTING_APP_DIR", overrideDir, PATH_CAP) && exists(overrideDir)) {
        swprintf_s(appDir, PATH_CAP, L"%ls", overrideDir);
        swprintf_s(probe, PATH_CAP, L"%ls\\..", appDir);
        GetFullPathNameW(probe, PATH_CAP, appRoot, NULL);
        swprintf_s(electron, PATH_CAP, L"%ls\\electron\\electron.exe", appRoot);
    } else {
        swprintf_s(appDir, PATH_CAP, L"%ls\\app\\desktop-pkg", exe);
        swprintf_s(electron, PATH_CAP, L"%ls\\app\\electron\\electron.exe", exe);
        swprintf_s(probe, PATH_CAP, L"%ls\\package.json", appDir);
        if (exists(electron) && exists(probe)) {
            swprintf_s(appRoot, PATH_CAP, L"%ls\\app", exe);
        } else {
            swprintf_s(appDir, PATH_CAP, L"%ls\\desktop-pkg", exe);
            swprintf_s(electron, PATH_CAP, L"%ls\\electron\\electron.exe", exe);
            swprintf_s(probe, PATH_CAP, L"%ls\\package.json", appDir);
            if (exists(electron) && exists(probe)) {
                swprintf_s(appRoot, PATH_CAP, L"%ls", exe);
            } else {
                wchar_t msg[2048];
                swprintf_s(msg, 2048,
                    L"Arcode Testing cannot start.\n\n"
                    L"Keep \"Arcode Testing.exe\" in the repo root next to the app folder "
                    L"(expected app\\electron\\electron.exe and app\\desktop-pkg\\package.json), "
                    L"or copy it into the app folder next to arcode.exe.\n\nLauncher folder:\n%ls",
                    exe);
                showError(msg);
                return 78;
            }
        }
    }
    if (!exists(electron)) {
        wchar_t msg[1024];
        swprintf_s(msg, 1024, L"Arcode Testing cannot start.\n\nMissing Electron runtime:\n%ls", electron);
        showError(msg);
        return 78;
    }

    // Isolated testing profile.
    wchar_t profile[PATH_CAP];
    wchar_t envValue[PATH_CAP];
    if (envNonEmpty(L"ARCODE_TESTING_PROFILE", envValue, PATH_CAP)) {
        swprintf_s(profile, PATH_CAP, L"%ls", envValue);
    } else {
        wchar_t localAppData[PATH_CAP] = L"";
        if (!envNonEmpty(L"LOCALAPPDATA", localAppData, PATH_CAP)) {
            wchar_t userProfile[PATH_CAP];
            if (envNonEmpty(L"USERPROFILE", userProfile, PATH_CAP)) {
                swprintf_s(localAppData, PATH_CAP, L"%ls\\AppData\\Local", userProfile);
            }
        }
        if (!localAppData[0]) {
            showError(L"Arcode Testing: cannot resolve LOCALAPPDATA for the testing profile.\n\n"
                      L"Set ARCODE_TESTING_PROFILE to a writable folder and start again.");
            return 1;
        }
        swprintf_s(profile, PATH_CAP, L"%ls\\ArcodeTesting", localAppData);
    }

    wchar_t appdataDir[PATH_CAP];
    wchar_t userdataDir[PATH_CAP];
    wchar_t tmpDir[PATH_CAP];
    swprintf_s(appdataDir, PATH_CAP, L"%ls\\appdata", profile);
    swprintf_s(userdataDir, PATH_CAP, L"%ls\\userdata", profile);
    swprintf_s(tmpDir, PATH_CAP, L"%ls\\tmp", profile);

    if (!makeDirs(appdataDir) || !makeDirs(userdataDir) || !makeDirs(tmpDir)) {
        DWORD err = GetLastError();
        wchar_t msg[1024];
        swprintf_s(msg, 1024, L"Arcode Testing could not create its testing profile (error %lu):\n%ls", (unsigned long)err, profile);
        showError(msg);
        return 1;
    }

    // Testing-only environment for the child. The launcher process exits when
    // the app exits, so these never leak into anything else.
    SetEnvironmentVariableW(L"ELECTRON_RUN_AS_NODE", NULL);
    SetEnvironmentVariableW(L"ARCODE_ALLOW_DEVTOOLS", L"1");
    SetEnvironmentVariableW(L"APPDATA", appdataDir);
    SetEnvironmentVariableW(L"OPENCODE_DESKTOP_USER_DATA", userdataDir);
    SetEnvironmentVariableW(L"TEMP", tmpDir);
    SetEnvironmentVariableW(L"TMP", tmpDir);
    // Separate CDP port: the normal dev instance owns 9222 while it runs.
    wchar_t port[32];
    if (envNonEmpty(L"ARCODE_TESTING_DEBUG_PORT", port, 32)) {
        SetEnvironmentVariableW(L"OPENCODE_DESKTOP_REMOTE_DEBUGGING_PORT", port);
    } else if (!envNonEmpty(L"OPENCODE_DESKTOP_REMOTE_DEBUGGING_PORT", port, 32)) {
        SetEnvironmentVariableW(L"OPENCODE_DESKTOP_REMOTE_DEBUGGING_PORT", L"9223");
    }

    const wchar_t *tail = skipProgram(GetCommandLineW());
    size_t capacity = wcslen(electron) + wcslen(appDir) + wcslen(tail) + 32;
    wchar_t *args = (wchar_t *)calloc(capacity, sizeof(wchar_t));
    if (!args) {
        showError(L"Arcode Testing: out of memory.");
        return 1;
    }
    if (*tail) {
        swprintf_s(args, capacity, L"\"%ls\" \"%ls\" %ls", electron, appDir, tail);
    } else {
        swprintf_s(args, capacity, L"\"%ls\" \"%ls\"", electron, appDir);
    }

    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_SHOWNORMAL;
    ZeroMemory(&pi, sizeof(pi));

    if (!CreateProcessW(electron, args, NULL, NULL, FALSE, 0, NULL, appRoot, &si, &pi)) {
        DWORD err = GetLastError();
        wchar_t msg[1024];
        swprintf_s(msg, 1024, L"Arcode Testing could not start Electron (error %lu).\n\n%ls\n\nTesting profile:\n%ls", (unsigned long)err, electron, profile);
        showError(msg);
        free(args);
        return 1;
    }

    WaitForSingleObject(pi.hProcess, INFINITE);
    DWORD code = 1;
    GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    free(args);
    if (code != 0) {
        wchar_t msg[1024];
        swprintf_s(msg, 1024, L"Arcode Testing exited with code %lu.\n\nTesting profile:\n%ls", (unsigned long)code, profile);
        showError(msg);
    }
    return (int)code;
}
