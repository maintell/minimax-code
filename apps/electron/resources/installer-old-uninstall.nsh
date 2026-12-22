; Pre-uninstall staging, cleanup and failure diagnostics for Windows upgrades.
;
; Addresses three upgrade failure modes when invoking the on-disk old uninstaller:
; 1. Cross-volume staging: un.atomicRMDir moves the entire old installation into
;    $PLUGINSDIR\old-install (under %TEMP%, typically on C:). When the app is
;    installed on another drive (e.g. D:/E:), MoveFileW degrades into a full
;    cross-drive copy+delete (~750+ MB including ~420 MB resources\app.asar)
;    that fails with ERROR_DISK_FULL (112) when C: is low on space or with
;    ERROR_ACCESS_DENIED (5) when core files carry FILE_ATTRIBUTE_READONLY.
;    Redirecting TMP/TEMP for the old-uninstaller child process to a verified
;    writable sibling directory on the install volume keeps $PLUGINSDIR\old-install
;    on the same NTFS volume so Rename stays an O(1) metadata move.
; 2. Post-uninstall cleanup: always restores the installer's original TMP/TEMP
;    environment and removes the temporary staging directory across all exit paths.
; 3. Accurate retry diagnostics and prompt: when the old uninstaller still fails
;    after 5 retries, probes DELETE access and Windows Restart Manager (rstrtmgr)
;    on core files so logs record win32_error + holder PID/process, and avoids
;    telling the user to close an already-exited MiniMax Code process.

!include "LogicLib.nsh"

!macro customPrepareOldUninstall OLD_INSTALL_DIR
  Push "${OLD_INSTALL_DIR}"
  Call MCodePrepareOldUninstall
!macroend

!macro customCheckOldUninstallCompletedAfterError OLD_INSTALL_DIR ROOT_KEY EXIT_CODE_VAR ATTEMPT_VALUE
  StrCpy $MCodePostCheckUninstallStr ""
  !insertmacro readReg $MCodePostCheckUninstallStr "${ROOT_KEY}" "${UNINSTALL_REGISTRY_KEY}" UninstallString
  !ifdef UNINSTALL_REGISTRY_KEY_2
    ${If} $MCodePostCheckUninstallStr == ""
      !insertmacro readReg $MCodePostCheckUninstallStr "${ROOT_KEY}" "${UNINSTALL_REGISTRY_KEY_2}" UninstallString
    ${EndIf}
  !endif
  ClearErrors
  StrCpy $MCodePostCheckAttempt "${ATTEMPT_VALUE}"
  Push "${OLD_INSTALL_DIR}"
  Push ${EXIT_CODE_VAR}
  Call MCodeCheckOldUninstallCompletedAfterError
  Pop ${EXIT_CODE_VAR}
!macroend

!macro customAfterOldUninstall OLD_INSTALL_DIR
  Push "${OLD_INSTALL_DIR}"
  Call MCodeCleanupAfterOldUninstall
!macroend

!macro customOnOldUninstallRetriesExhausted OLD_INSTALL_DIR EXIT_CODE RETRY_LABEL CANCEL_LABEL
  Push "${OLD_INSTALL_DIR}"
  Push "${EXIT_CODE}"
  Call MCodeHandleOldUninstallRetriesExhausted
  StrCmp $MCodeOldUninstallRetryDecision "retry" ${RETRY_LABEL} ${CANCEL_LABEL}
!macroend

!macro customOldUninstallFunctions
  Var /GLOBAL MCodePostCheckUninstallStr
  Var /GLOBAL MCodePostCheckAttempt
  Var /GLOBAL MCodeSavedInstallLocation
  Var /GLOBAL MCodeSameVolTempDir
  Var /GLOBAL MCodeHasSavedTmp
  Var /GLOBAL MCodeSavedEnvTmp
  Var /GLOBAL MCodeHasSavedTemp
  Var /GLOBAL MCodeSavedEnvTemp
  Var /GLOBAL MCodeOldUninstallRetryDecision

  ; Clears FILE_ATTRIBUTE_READONLY (0x1) on a regular non-reparse file (\? path).
  ; Preserves registers and incoming error flag.
  Function MCodeClearReadOnlyIfPresent
    Exch $0
    Push $1
    Push $2
    Push $3
    Push $4

    IfErrors 0 +3
      StrCpy $4 1
      Goto +2
    StrCpy $4 0
    ClearErrors

    System::Call 'kernel32::GetFileAttributesW(w r0) i.r1'
    ${If} $1 != -1
      IntOp $2 $1 & 0x10
      ${If} $2 == 0
        IntOp $2 $1 & 0x400
        ${If} $2 == 0
          IntOp $2 $1 & 0x1
          ${If} $2 != 0
            IntOp $2 $1 & 0xFFFFFFFE
            ${If} $2 == 0
              StrCpy $2 0x80
            ${EndIf}
            System::Call 'kernel32::SetFileAttributesW(w r0, i r2) i.r3'
            !insertmacro customInstallerLog "event=old_file_readonly_cleared result=$3 path=$0"
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${EndIf}

    StrCmp $4 1 0 +3
      SetErrors
      Goto +2
    ClearErrors
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd

  ; Returns "1" iff input is a canonical positive 32-bit decimal PID ("1".."2147483647").
  ; IntOp parses signed 32-bit decimal and formats back without leading zeros, so "$1" == "$0"
  ; rejects non-digits, empty strings, "0", negatives, leading zeros, and 32-bit overflow.
  Function MCodeIsPositiveDecimalPid
    Exch $0
    Push $1

    IntOp $1 $0 + 0
    ${If} $1 > 0
    ${AndIf} "$1" == "$0"
      StrCpy $0 "1"
    ${Else}
      StrCpy $0 "0"
    ${EndIf}

    Pop $1
    Exch $0
  FunctionEnd

  ; Returns "1" if any uninstaller process (old-uninstaller.exe / Au_.exe /
  ; Uninstall *.exe) is currently alive, OR if Toolhelp32 snapshot fails
  ; (fail-closed so an orphan uninstaller's staging tree is never swept mid-rollback).
  Function MCodeIsAnyUninstallerProcessRunning
    Push $0
    Push $1 ; hSnap
    Push $2 ; PROCESSENTRY32W buffer (556 bytes)
    Push $3 ; status / exe name
    Push $4 ; ptr

    StrCpy $0 "1"
    System::Call 'kernel32::CreateToolhelp32Snapshot(i 2, i 0) p.r1'
    ${If} $1 == -1
    ${OrIf} $1 == 0
      Goto _mcode_uninst_proc_out
    ${EndIf}

    System::Alloc 556
    Pop $2
    ${If} $2 == 0
      System::Call 'kernel32::CloseHandle(p r1) i.r3'
      Goto _mcode_uninst_proc_out
    ${EndIf}

    System::Call '*$2(i 556)'
    System::Call 'kernel32::Process32FirstW(p r1, p r2) i.r3'
    ${If} $3 == 0
      System::Free $2
      System::Call 'kernel32::CloseHandle(p r1) i.r3'
      Goto _mcode_uninst_proc_out
    ${EndIf}

    StrCpy $0 "0"
    ${DoWhile} $3 != 0
      IntOp $4 $2 + 36
      System::Call 'kernel32::lstrcpynW(w .r3, p r4, i 260) p.r4'
      ${If} $3 == "old-uninstaller.exe"
      ${OrIf} $3 == "Au_.exe"
      !ifdef UNINSTALL_FILENAME
      ${OrIf} $3 == "${UNINSTALL_FILENAME}"
      !endif
        StrCpy $0 "1"
        ${ExitDo}
      ${EndIf}
      System::Call '*$2(i 556)'
      System::Call 'kernel32::Process32NextW(p r1, p r2) i.r3'
    ${Loop}

    System::Free $2
    System::Call 'kernel32::CloseHandle(p r1) i.r3'

    _mcode_uninst_proc_out:
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Exch $0
  FunctionEnd

  ; Sweeps stale <baseDir>\.mc-upd-<pid> directories left behind if a
  ; previous installer was forcefully terminated mid-upgrade, skipping when any
  ; orphan uninstaller process is still alive, skipping live installer PIDs
  ; (including elevated PIDs returning ERROR_ACCESS_DENIED=5), and atomically
  ; claim-renaming the directory before deletion so any open handle inside the
  ; subtree aborts deletion without touching a single staged file.
  Function MCodeSweepStaleUpgradeTempDirs
    Exch $0 ; currentPid
    Exch
    Exch $1 ; baseDir (no trailing slash, verified non-reparse)
    Push $2
    Push $3
    Push $4
    Push $5
    Push $6
    Push $7
    Push $8
    Push $9

    Call MCodeIsAnyUninstallerProcessRunning
    Pop $2
    ${If} $2 == "1"
      !insertmacro customInstallerLog "event=old_uninstaller_stale_temp_skipped reason=uninstaller_running"
      Goto _mcode_sweep_exit
    ${EndIf}

    Push ""
    ClearErrors
    FindFirst $2 $3 "$1\.mc-upd-*"
    ${If} ${Errors}
      ClearErrors
      Goto _mcode_sweep_find_done
    ${EndIf}

    _mcode_sweep_scan_loop:
      StrCmp $3 "" _mcode_sweep_close_find
      StrCpy $4 $3 8 0
      ${If} $4 == ".mc-upd-"
        StrCpy $4 $3 "" 8
        ${If} $4 != $0
          Push $4
          Call MCodeIsPositiveDecimalPid
          Pop $5
          ${If} $5 == "1"
            ; PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            System::Call 'kernel32::OpenProcess(i 0x1000, i 0, i r4) p.r5 ?e'
            Pop $6
            StrCpy $7 "0" ; 1 = alive
            ${If} $5 != 0
              StrCpy $8 0
              System::Call 'kernel32::GetExitCodeProcess(p r5, *i .r8) i.r9'
              System::Call 'kernel32::CloseHandle(p r5) i.r6'
              ${If} $9 != 0
              ${AndIf} $8 == 259
                StrCpy $7 "1"
              ${EndIf}
            ${ElseIf} $6 == 5
              StrCpy $7 "1"
            ${EndIf}

            ${If} $7 == "0"
              Push $3
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${EndIf}
      FindNext $2 $3
      Goto _mcode_sweep_scan_loop

    _mcode_sweep_close_find:
    FindClose $2
    ClearErrors

    _mcode_sweep_find_done:
    Push "$1\.mc-upd-$0"
    Call MCodeToExtendedWin32Path
    Pop $8
    StrCpy $9 "0" ; 1 = stop claiming because claim target could not be cleared
    _mcode_sweep_remove_loop:
      Pop $3
      ${If} $3 != ""
        ${If} $9 == "0"
        ${AndIf} $8 != ""
          Push "$1\$3"
          Call MCodeToExtendedWin32Path
          Pop $4
          ${If} $4 != ""
            Push $4
            Call MCodeIsNonReparseDirectory
            Pop $5
            ${If} $5 == "1"
              System::Call 'kernel32::GetFileAttributesW(w r8) i.r6'
              ${If} $6 == -1
                ; Atomic NTFS subtree lock check: fails without modifying any file
                ; if any process still holds a handle, mapped DLL, or CWD inside $4.
                System::Call 'kernel32::MoveFileW(w r4, w r8) i.r6 ?e'
                Pop $7
                ${If} $6 != 0
                  Push $8
                  Call MCodeRemoveLongPathTree
                  Pop $5
                  !insertmacro customInstallerLog "event=old_uninstaller_stale_temp_swept result=$5 dir=$3"
                  ${If} $5 != "1"
                    StrCpy $9 "1"
                  ${EndIf}
                ${Else}
                  !insertmacro customInstallerLog "event=old_uninstaller_stale_temp_busy win32_error=$7 dir=$3"
                ${EndIf}
              ${EndIf}
            ${EndIf}
          ${EndIf}
        ${EndIf}
        Goto _mcode_sweep_remove_loop
      ${EndIf}

    _mcode_sweep_exit:
    ClearErrors
    Pop $9
    Pop $8
    Pop $7
    Pop $6
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd

  ; Strips surrounding quotes, normalizes '/' to '\', and trims non-root trailing slashes.
  Function MCodeNormalizeWin32DirPath
    Exch $0
    Push $1
    Push $2
    Push $3

    StrLen $1 $0
    ${If} $1 >= 2
      StrCpy $2 $0 1 0
      StrCpy $3 $0 1 -1
      ${If} $2 == '"'
      ${AndIf} $3 == '"'
        IntOp $1 $1 - 2
        StrCpy $0 $0 $1 1
      ${EndIf}
    ${EndIf}

    StrLen $1 $0
    StrCpy $2 0
    ${DoWhile} $2 < $1
      StrCpy $3 $0 1 $2
      ${If} $3 == "/"
        StrCpy $3 $0 $2 0
        IntOp $2 $2 + 1
        StrCpy $0 $0 "" $2
        StrCpy $0 "$3\$0"
        IntOp $2 $2 - 1
      ${EndIf}
      IntOp $2 $2 + 1
    ${Loop}

    _mcode_norm_trim_loop:
      StrLen $1 $0
      ${If} $1 > 3
        StrCpy $2 $0 1 -1
        ${If} $2 == "\"
          StrCpy $0 $0 -1
          Goto _mcode_norm_trim_loop
        ${EndIf}
      ${EndIf}

    Pop $3
    Pop $2
    Pop $1
    Exch $0
  FunctionEnd

  ; Attempts to activate a same-volume staging directory <baseJoinPrefix>\.mc-upd-<pid>
  ; under a verified non-reparse <baseVerifyPath>. Rejects any candidate longer than
  ; the current $TEMP so old-uninstaller.exe's $PLUGINSDIR\old-install target path
  ; never exceeds what system $TEMP would have produced under Win32 MAX_PATH (259).
  ; Stack in: baseVerifyPath, baseJoinPrefix (top). Stack out: "1" if enabled, "0" otherwise.
  Function MCodeTryActivateSameVolBase
    Exch $0 ; baseJoinPrefix (no trailing slash, e.g. "E:\Program Files" or "E:")
    Exch
    Exch $1 ; baseVerifyPath (Win32 dir path, e.g. "E:\Program Files" or "E:\")
    Push $2
    Push $3
    Push $4
    Push $5
    Push $6

    StrCpy $6 "0"

    Push $1
    Call MCodeToExtendedWin32Path
    Pop $2
    ${If} $2 == ""
      Goto _mcode_try_sv_done
    ${EndIf}
    Push $2
    Call MCodeIsNonReparseDirectory
    Pop $2
    ${If} $2 != "1"
      Goto _mcode_try_sv_done
    ${EndIf}

    System::Call 'kernel32::GetCurrentProcessId() i.r2'
    Push "$0"
    Push "$2"
    Call MCodeSweepStaleUpgradeTempDirs

    StrCpy $3 "$0\.mc-upd-$2"
    StrLen $4 $3
    StrLen $5 $TEMP
    ${If} $4 > $5
      !insertmacro customInstallerLog "event=old_uninstaller_same_volume_temp status=candidate_too_long candidate_len=$4 temp_len=$5 candidate=$3"
      Goto _mcode_try_sv_done
    ${EndIf}

    Push $3
    Call MCodeToExtendedWin32Path
    Pop $4
    ${If} $4 == ""
      Goto _mcode_try_sv_done
    ${EndIf}
    System::Call 'kernel32::GetFileAttributesW(w r4) i.r5'
    ${If} $5 != -1
      Goto _mcode_try_sv_done
    ${EndIf}

    ClearErrors
    CreateDirectory "$3"
    ${If} ${Errors}
      ClearErrors
      Goto _mcode_try_sv_done
    ${EndIf}

    Push $4
    Call MCodeIsNonReparseDirectory
    Pop $4
    ${If} $4 != "1"
      RMDir "$3"
      Goto _mcode_try_sv_done
    ${EndIf}

    ClearErrors
    FileOpen $4 "$3\.probe" w
    ${If} ${Errors}
      ClearErrors
      RMDir "$3"
      Goto _mcode_try_sv_done
    ${EndIf}
    FileWrite $4 "ok"
    FileClose $4
    Delete "$3\.probe"
    ${If} ${Errors}
      ClearErrors
      RMDir "$3"
      Goto _mcode_try_sv_done
    ${EndIf}

    StrCpy $MCodeHasSavedTmp "0"
    StrCpy $MCodeSavedEnvTmp ""
    StrCpy $MCodeHasSavedTemp "0"
    StrCpy $MCodeSavedEnvTemp ""

    System::Call 'kernel32::GetEnvironmentVariableW(w "TMP", w .r4, i ${NSIS_MAX_STRLEN}) i.r5'
    ${If} $5 > 0
    ${AndIf} $5 < ${NSIS_MAX_STRLEN}
      StrCpy $MCodeHasSavedTmp "1"
      StrCpy $MCodeSavedEnvTmp $4
    ${EndIf}

    System::Call 'kernel32::GetEnvironmentVariableW(w "TEMP", w .r4, i ${NSIS_MAX_STRLEN}) i.r5'
    ${If} $5 > 0
    ${AndIf} $5 < ${NSIS_MAX_STRLEN}
      StrCpy $MCodeHasSavedTemp "1"
      StrCpy $MCodeSavedEnvTemp $4
    ${EndIf}

    System::Call 'kernel32::SetEnvironmentVariableW(w "TMP", w r3) i.r4'
    System::Call 'kernel32::SetEnvironmentVariableW(w "TEMP", w r3) i.r5'
    ${If} $4 == 0
    ${OrIf} $5 == 0
      ${If} $MCodeHasSavedTmp == "1"
        System::Call 'kernel32::SetEnvironmentVariableW(w "TMP", w "$MCodeSavedEnvTmp") i.r4'
      ${Else}
        System::Call 'kernel32::SetEnvironmentVariableW(w "TMP", p 0) i.r4'
      ${EndIf}
      ${If} $MCodeHasSavedTemp == "1"
        System::Call 'kernel32::SetEnvironmentVariableW(w "TEMP", w "$MCodeSavedEnvTemp") i.r4'
      ${Else}
        System::Call 'kernel32::SetEnvironmentVariableW(w "TEMP", p 0) i.r4'
      ${EndIf}
      StrCpy $MCodeHasSavedTmp "0"
      StrCpy $MCodeSavedEnvTmp ""
      StrCpy $MCodeHasSavedTemp "0"
      StrCpy $MCodeSavedEnvTemp ""
      RMDir "$3"
      Goto _mcode_try_sv_done
    ${EndIf}

    StrCpy $MCodeSameVolTempDir "$3"
    !insertmacro customInstallerLog "event=old_uninstaller_same_volume_temp status=enabled temp_dir=$MCodeSameVolTempDir"
    StrCpy $6 "1"

    _mcode_try_sv_done:
    StrCpy $0 $6
    Pop $6
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Exch $0
  FunctionEnd

  ; Prepares old installation before old-uninstaller.exe runs:
  ; 1) clears read-only attributes on core files;
  ; 2) sets same-volume TMP/TEMP when $installationDir and $TEMP are on different drives.
  Function MCodePrepareOldUninstall
    Exch $0
    Push $1
    Push $2
    Push $3
    Push $4
    Push $5
    Push $6
    Push $7

    IfErrors 0 +3
      StrCpy $7 1
      Goto +2
    StrCpy $7 0
    ClearErrors

    StrCpy $MCodeSameVolTempDir ""
    StrCpy $MCodeHasSavedTmp "0"
    StrCpy $MCodeSavedEnvTmp ""
    StrCpy $MCodeHasSavedTemp "0"
    StrCpy $MCodeSavedEnvTemp ""
    StrCpy $MCodeSavedInstallLocation ""

    Push $0
    Call MCodeNormalizeWin32DirPath
    Pop $1

    StrLen $2 $1
    ${If} $2 > 3
      StrCpy $MCodeSavedInstallLocation "$1"
    ${EndIf}

    ; 0. Read-only guard: refuse to invoke legacy old-uninstaller.exe when user data
    ; (.minimax / .minimax-* / .mavis) lives inside $1, prompting the user to relocate
    ; their data directory first rather than letting old-uninstaller sweep it.
    Push $1
    Call MCodeGuardColocatedUserDataBeforeOldUninstall

    ; 1. Clear read-only attribute on core files under non-reparse directories.
    Push $1
    Call MCodeToExtendedWin32Path
    Pop $2
    ${If} $2 != ""
      Push $2
      Call MCodeIsNonReparseDirectory
      Pop $3
      ${If} $3 == "1"
        Push "$2\${APP_EXECUTABLE_FILENAME}"
        Call MCodeClearReadOnlyIfPresent
        Push "$2\chrome_100_percent.pak"
        Call MCodeClearReadOnlyIfPresent
        Push "$2\resources"
        Call MCodeIsNonReparseDirectory
        Pop $3
        ${If} $3 == "1"
          Push "$2\resources\app.asar"
          Call MCodeClearReadOnlyIfPresent
        ${EndIf}
      ${EndIf}
    ${EndIf}

    ; 2. Check if $1 (<Drive>:...) and $TEMP (<Drive>:...) live on different drive letters.
    StrLen $2 $1
    StrLen $3 $TEMP
    ${If} $2 <= 3
    ${OrIf} $3 < 3
      Goto _mcode_prep_done
    ${EndIf}

    StrCpy $2 $1 1 1
    StrCpy $3 $TEMP 1 1
    ${If} $2 != ":"
    ${OrIf} $3 != ":"
      Goto _mcode_prep_done
    ${EndIf}

    StrCpy $2 $1 2 0
    StrCpy $3 $TEMP 2 0
    ; NSIS StrCmp / LogicLib == is case-insensitive, so "e:" == "E:".
    ${If} $2 == $3
      Goto _mcode_prep_done
    ${EndIf}

    ; Compute parent directory of $1.
    StrLen $3 $1
    StrCpy $4 $3
    _mcode_parent_scan:
      IntOp $4 $4 - 1
      ${If} $4 <= 2
        StrCpy $5 "$2\"
        StrCpy $6 "$2"
        Goto _mcode_parent_ready
      ${EndIf}
      StrCpy $5 $1 1 $4
      ${If} $5 == "\"
      ${OrIf} $5 == "/"
        StrCpy $5 $1 $4 0
        StrCpy $6 $5
        Goto _mcode_parent_ready
      ${EndIf}
      Goto _mcode_parent_scan

    _mcode_parent_ready:
    Push "$5"
    Push "$6"
    Call MCodeTryActivateSameVolBase
    Pop $3
    ${If} $3 == "1"
      Goto _mcode_prep_done
    ${EndIf}

    ; Deep custom install paths can make <parent>\.mc-upd-<pid> longer than
    ; $TEMP (or <parent> may be read-only); try a short directory at the target
    ; volume root (<Drive>:\.mc-upd-<pid>) before falling back to system $TEMP.
    ${If} $6 != $2
      Push "$2\"
      Push "$2"
      Call MCodeTryActivateSameVolBase
      Pop $3
      ${If} $3 == "1"
        Goto _mcode_prep_done
      ${EndIf}
    ${EndIf}

    !insertmacro customInstallerLog "event=old_uninstaller_same_volume_temp status=fallback_system_temp old_dir=$1"

    _mcode_prep_done:
    StrCmp $7 1 0 +3
      SetErrors
      Goto +2
    ClearErrors
    Pop $7
    Pop $6
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd

  ; Restores original TMP/TEMP and removes the temporary same-volume staging directory.
  ; Preserves all registers (including $R0) and incoming NSIS error flag.
  Function MCodeCleanupAfterOldUninstall
    Exch $0
    Push $1
    Push $2
    Push $3

    IfErrors 0 +3
      StrCpy $3 1
      Goto +2
    StrCpy $3 0
    ClearErrors

    ${If} $MCodeSameVolTempDir != ""
      ${If} $MCodeHasSavedTmp == "1"
        System::Call 'kernel32::SetEnvironmentVariableW(w "TMP", w "$MCodeSavedEnvTmp") i.r1'
      ${Else}
        System::Call 'kernel32::SetEnvironmentVariableW(w "TMP", p 0) i.r1'
      ${EndIf}

      ${If} $MCodeHasSavedTemp == "1"
        System::Call 'kernel32::SetEnvironmentVariableW(w "TEMP", w "$MCodeSavedEnvTemp") i.r1'
      ${Else}
        System::Call 'kernel32::SetEnvironmentVariableW(w "TEMP", p 0) i.r1'
      ${EndIf}

      StrCpy $1 "0"
      Push $MCodeSameVolTempDir
      Call MCodeToExtendedWin32Path
      Pop $2
      ${If} $2 != ""
        Push $2
        Call MCodeIsNonReparseDirectory
        Pop $1
        ${If} $1 == "1"
          Push $2
          Call MCodeRemoveLongPathTree
          Pop $1
        ${Else}
          StrCpy $1 "0"
        ${EndIf}
      ${EndIf}
      ${If} $1 == "1"
        !insertmacro customInstallerLog "event=old_uninstaller_same_volume_temp status=cleaned temp_dir=$MCodeSameVolTempDir"
      ${Else}
        !insertmacro customInstallerLog "event=old_uninstaller_same_volume_temp status=clean_failed temp_dir=$MCodeSameVolTempDir"
      ${EndIf}
      StrCpy $MCodeSameVolTempDir ""
      StrCpy $MCodeHasSavedTmp "0"
      StrCpy $MCodeSavedEnvTmp ""
      StrCpy $MCodeHasSavedTemp "0"
      StrCpy $MCodeSavedEnvTemp ""
    ${EndIf}

    ; old-uninstaller.exe deletes HKCU\${INSTALL_REGISTRY_KEY} at the end of its section.
    ; If the upgrade is still failing ($R0 != 0) and about to abort before installSection
    ; writes InstallLocation back, restore InstallLocation in per-user mode so manual
    ; recovery reinstall still defaults to the user's chosen directory.
    ${If} $MCodeSavedInstallLocation != ""
    ${AndIf} $R0 != 0
    ${AndIf} $installMode == "CurrentUser"
      SetRegView 64
      ReadRegStr $1 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
      ${If} $1 == ""
        WriteRegExpandStr HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation "$MCodeSavedInstallLocation"
        !insertmacro customInstallerLog "event=old_uninstaller_restored_install_location install_dir=$MCodeSavedInstallLocation"
      ${EndIf}
    ${EndIf}
    StrCpy $MCodeSavedInstallLocation ""

    StrCmp $3 1 0 +3
      SetErrors
      Goto +2
    ClearErrors
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd

  ; Returns "1" iff an extended Win32 path (\\?\) is strictly confirmed absent
  ; (GetFileAttributesW == -1 with ERROR_FILE_NOT_FOUND=2 or ERROR_PATH_NOT_FOUND=3).
  Function MCodeIsPathConfirmedAbsent
    Exch $0
    Push $1
    Push $2

    System::Call 'kernel32::GetFileAttributesW(w r0) i.r1 ?e'
    Pop $2
    ${If} $1 == -1
    ${AndIf} $2 == 2
      StrCpy $0 "1"
    ${ElseIf} $1 == -1
    ${AndIf} $2 == 3
      StrCpy $0 "1"
    ${Else}
      StrCpy $0 "0"
    ${EndIf}

    Pop $2
    Pop $1
    Exch $0
  FunctionEnd

  ; Verifies whether old-uninstaller.exe already finished removing the previous
  ; installation and its Uninstall registry entry before crashing during ExitProcess
  ; teardown (e.g. 0xC0000374 in an injected WOW64 DLL). Replaces EXIT_CODE with "0"
  ; only when registry UninstallString is cleared, no process runs in OLD_INSTALL_DIR,
  ; and core payload files plus the on-disk uninstaller are all confirmed absent.
  Function MCodeCheckOldUninstallCompletedAfterError
    Exch $0 ; EXIT_CODE
    Exch
    Exch $1 ; OLD_INSTALL_DIR
    Push $2
    Push $3
    Push $4
    Push $5

    IfErrors 0 +3
      StrCpy $5 1
      Goto +2
    StrCpy $5 0
    ClearErrors

    ${If} $0 == 0
    ${OrIf} $MCodePostCheckUninstallStr != ""
      Goto _mcode_post_check_done
    ${EndIf}

    Push "$1"
    Call MCodeNormalizeWin32DirPath
    Pop $2
    StrLen $3 $2
    ${If} $3 <= 3
      Goto _mcode_post_check_done
    ${EndIf}

    Push "$2"
    Call MCodeToExtendedWin32Path
    Pop $3
    ${If} $3 == ""
      Goto _mcode_post_check_done
    ${EndIf}

    Push "$3\${APP_EXECUTABLE_FILENAME}"
    Call MCodeIsPathConfirmedAbsent
    Pop $4
    ${If} $4 != "1"
      Goto _mcode_post_check_done
    ${EndIf}

    Push "$3\resources\app.asar"
    Call MCodeIsPathConfirmedAbsent
    Pop $4
    ${If} $4 != "1"
      Goto _mcode_post_check_done
    ${EndIf}

    Push "$3\chrome_100_percent.pak"
    Call MCodeIsPathConfirmedAbsent
    Pop $4
    ${If} $4 != "1"
      Goto _mcode_post_check_done
    ${EndIf}

    Push "$3\${UNINSTALL_FILENAME}"
    Call MCodeIsPathConfirmedAbsent
    Pop $4
    ${If} $4 != "1"
      Goto _mcode_post_check_done
    ${EndIf}

    Push "$2"
    Call MCodeProbeInstDirProcessRunning
    Pop $4
    ${If} $4 != "1"
      Goto _mcode_post_check_done
    ${EndIf}

    !insertmacro customInstallerLog "event=old_uninstaller_completed_after_nonzero_exit exit_code=$0 attempt=$MCodePostCheckAttempt old_dir=$2"
    StrCpy $0 "0"

    _mcode_post_check_done:
    StrCmp $5 1 0 +3
      SetErrors
      Goto +2
    ClearErrors
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Exch $0
  FunctionEnd

  ; Checks whether any live process has its executable image inside <oldInstallDir>\
  ; via Toolhelp32 + OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION) + QueryFullProcessImageNameW.
  ; Fails closed ("0") if snapshot/allocation fails so we never claim the app has exited
  ; without inspecting live processes, and checks PROCESSENTRY32W.szExeFile when OpenProcess
  ; returns ERROR_ACCESS_DENIED (5) so an elevated MiniMax Code.exe instance is still
  ; detected as running without false-matching external scanners like MsMpEng.exe.
  Function MCodeProbeInstDirProcessRunning
    Exch $0 ; normalized Win32 dir path (no trailing slash, '\' separators)
    Push $1 ; hSnap
    Push $2 ; PROCESSENTRY32W buffer (556 bytes on 32-bit Unicode NSIS)
    Push $3 ; image path buffer (65536 bytes = 32768 WCHARs)
    Push $4 ; prefix "$0\"
    Push $5 ; prefix length
    Push $6 ; pid / API status
    Push $7 ; hProc
    Push $8 ; cch / error code / extracted prefix or szExeFile
    Push $9 ; result ("1" = verified none running, "0" = running or unverified)

    StrCpy $9 "0"
    StrCpy $4 "$0\"
    StrLen $5 $4
    ${If} $5 <= 3
    ${OrIf} $5 >= ${NSIS_MAX_STRLEN}
      Goto _mcode_probe_dir_proc_out
    ${EndIf}

    ; TH32CS_SNAPPROCESS = 0x2
    System::Call 'kernel32::CreateToolhelp32Snapshot(i 2, i 0) p.r1'
    ${If} $1 == -1
    ${OrIf} $1 == 0
      Goto _mcode_probe_dir_proc_out
    ${EndIf}

    System::Alloc 556
    Pop $2
    ${If} $2 == 0
      System::Call 'kernel32::CloseHandle(p r1) i.r6'
      Goto _mcode_probe_dir_proc_out
    ${EndIf}

    System::Alloc 65536
    Pop $3
    ${If} $3 == 0
      System::Free $2
      System::Call 'kernel32::CloseHandle(p r1) i.r6'
      Goto _mcode_probe_dir_proc_out
    ${EndIf}

    System::Call '*$2(i 556)'
    System::Call 'kernel32::Process32FirstW(p r1, p r2) i.r6'
    ${If} $6 != 0
      StrCpy $9 "1"
    ${EndIf}
    ${DoWhile} $6 != 0
      IntOp $8 $2 + 8
      System::Call '*$8(i .r6)'
      ${If} $6 > 4
        ; PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        System::Call 'kernel32::OpenProcess(i 0x1000, i 0, i r6) p.r7 ?e'
        Pop $8
        ${If} $7 != 0
          StrCpy $8 32767
          System::Call 'kernel32::QueryFullProcessImageNameW(p r7, i 0, p r3, *i r8r8) i.r6'
          System::Call 'kernel32::CloseHandle(p r7) i.r7'
          ${If} $6 != 0
            ${If} $8 >= $5
              IntOp $8 $5 + 1
              System::Call 'kernel32::lstrcpynW(w .r8, p r3, i r8) p.r6'
              ${If} $8 == $4
                StrCpy $9 "0"
                ${ExitDo}
              ${EndIf}
            ${EndIf}
          ${Else}
            IntOp $8 $2 + 36
            System::Call 'kernel32::lstrcpynW(w .r8, p r8, i 260) p.r6'
            ${If} $8 == "${APP_EXECUTABLE_FILENAME}"
              StrCpy $9 "0"
              ${ExitDo}
            ${EndIf}
          ${EndIf}
        ${ElseIf} $8 == 5
          ; Elevated process denied OpenProcess: inspect kernel-populated szExeFile.
          IntOp $8 $2 + 36
          System::Call 'kernel32::lstrcpynW(w .r8, p r8, i 260) p.r6'
          ${If} $8 == "${APP_EXECUTABLE_FILENAME}"
            StrCpy $9 "0"
            ${ExitDo}
          ${EndIf}
        ${EndIf}
      ${EndIf}
      System::Call '*$2(i 556)'
      System::Call 'kernel32::Process32NextW(p r1, p r2) i.r6'
    ${Loop}

    System::Free $3
    System::Free $2
    System::Call 'kernel32::CloseHandle(p r1) i.r6'

    _mcode_probe_dir_proc_out:
    StrCpy $0 $9
    Pop $9
    Pop $8
    Pop $7
    Pop $6
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Exch $0
  FunctionEnd

  ; Probes whether an existing file (\\?\ path) can be opened with DELETE access.
  ; Returns "0" when absent or deletable, otherwise the Win32 GetLastError() decimal string.

  Function MCodeProbeFileDeleteError
    Exch $0
    Push $1
    Push $2
    Push $3

    System::Call 'kernel32::GetFileAttributesW(w r0) i.r1 ?e'
    Pop $2
    ${If} $1 == -1
      ; Only ERROR_FILE_NOT_FOUND (2) and ERROR_PATH_NOT_FOUND (3) mean absent;
      ; preserve ERROR_ACCESS_DENIED (5) etc. when parent ACL blocks attribute reads.
      ${If} $2 == 2
      ${OrIf} $2 == 3
        StrCpy $0 "0"
      ${ElseIf} $2 == 0
        StrCpy $0 "5"
      ${Else}
        StrCpy $0 "$2"
      ${EndIf}
      Goto _mcode_probe_del_done
    ${EndIf}

    System::Call 'kernel32::CreateFileW(w r0, i 0x00010000, i 7, p 0, i 3, i 0x80, p 0) p.r1 ?e'
    Pop $2
    ${If} $1 != -1
      System::Call 'kernel32::CloseHandle(p r1) i.r3'
      StrCpy $0 "0"
    ${Else}
      StrCpy $0 "$2"
    ${EndIf}

    _mcode_probe_del_done:
    Pop $3
    Pop $2
    Pop $1
    Exch $0
  FunctionEnd

  ; Queries Windows Restart Manager (rstrtmgr.dll) for the first process holding
  ; a Win32 file path. Pushes holder AppName then holder PID ("0" / "" when none).
  Function MCodeQueryRestartManagerHolder
    Exch $0
    Push $1
    Push $2
    Push $3
    Push $4
    Push $5
    Push $6
    Push $7
    Push $8
    Push $9

    StrCpy $1 -1
    StrCpy $2 ""
    System::Call 'rstrtmgr::RmStartSession(*i .r1, i 0, w .r2) i.r6'
    StrCpy $2 "0"
    StrCpy $3 ""
    ${If} $6 != 0
    ${OrIf} $1 == -1
      Goto _mcode_rm_out
    ${EndIf}

    StrLen $8 $0
    IntOp $8 $8 + 1
    IntOp $9 $8 * 2
    System::Alloc $9
    Pop $5
    ${If} $5 == 0
      Goto _mcode_rm_end_session
    ${EndIf}
    System::Call 'kernel32::lstrcpynW(p r5, w r0, i r8) p.r9'

    System::Alloc 4
    Pop $4
    ${If} $4 == 0
      System::Free $5
      Goto _mcode_rm_end_session
    ${EndIf}
    System::Call '*$4(p r5)'

    System::Call 'rstrtmgr::RmRegisterResources(i r1, i 1, p r4, i 0, p 0, i 0, p 0) i.r6'
    ${If} $6 == 0
      StrCpy $7 0
      StrCpy $8 0
      StrCpy $9 0
      System::Call 'rstrtmgr::RmGetList(i r1, *i .r7, *i r8r8, p 0, *i .r9) i.r6'
      ${If} $6 == 234
      ${AndIf} $7 > 0
      ${AndIf} $7 <= 32
        IntOp $8 $7 * 668
        System::Alloc $8
        Pop $6
        ${If} $6 != 0
          StrCpy $8 $7
          System::Call 'rstrtmgr::RmGetList(i r1, *i .r7, *i r8r8, p r6, *i .r9) i.r9'
          ${If} $9 == 0
          ${AndIf} $8 > 0
            System::Call '*$6(i .r2)'
            IntOp $9 $6 + 12
            System::Call 'kernel32::lstrcpynW(w .r3, p r9, i 256) p.r9'
          ${EndIf}
          System::Free $6
        ${EndIf}
      ${EndIf}
    ${EndIf}

    System::Free $4
    System::Free $5

    _mcode_rm_end_session:
    System::Call 'rstrtmgr::RmEndSession(i r1) i.r9'

    _mcode_rm_out:
    ; Save results into $0 (PID) and $1 (AppName) before restoring $2..$9.
    StrCpy $0 "$2"
    StrCpy $1 "$3"
    Pop $9
    Pop $8
    Pop $7
    Pop $6
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Exch $1
    Exch
    Exch $0
  FunctionEnd

  ; Diagnoses why old-uninstaller.exe failed after 5 retries, logs structured
  ; evidence, and shows an accurate localized Retry/Cancel prompt (/SD IDCANCEL).
  Function MCodeHandleOldUninstallRetriesExhausted
    Exch $0 ; EXIT_CODE
    Exch
    Exch $1 ; OLD_INSTALL_DIR
    Push $2
    Push $3
    Push $4
    Push $5
    Push $6
    Push $7
    Push $8

    StrCpy $MCodeOldUninstallRetryDecision "cancel"

    Push $1
    Call MCodeNormalizeWin32DirPath
    Pop $2

    ; Check whether any live process image runs inside $OLD_INSTALL_DIR,
    ; and probe DELETE access on core files (app.asar -> main exe -> first pak).
    Push $2
    Call MCodeProbeInstDirProcessRunning
    Pop $3
    StrCpy $4 "0"
    StrCpy $5 ""
    Push $2
    Call MCodeToExtendedWin32Path
    Pop $6
    ${If} $6 != ""

      Push "$6\resources\app.asar"
      Call MCodeProbeFileDeleteError
      Pop $4
      ${If} $4 != "0"
        StrCpy $5 "resources\app.asar"
      ${Else}
        Push "$6\${APP_EXECUTABLE_FILENAME}"
        Call MCodeProbeFileDeleteError
        Pop $4
        ${If} $4 != "0"
          StrCpy $5 "${APP_EXECUTABLE_FILENAME}"
        ${Else}
          Push "$6\chrome_100_percent.pak"
          Call MCodeProbeFileDeleteError
          Pop $4
          ${If} $4 != "0"
            StrCpy $5 "chrome_100_percent.pak"
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${EndIf}

    StrCpy $7 "0"
    StrCpy $8 ""
    ${If} $5 != ""
    ${AndIf} $4 == "32"
      Push "$2\$5"
      Call MCodeQueryRestartManagerHolder
      Pop $7
      Pop $8
      ${If} $8 == "${APP_EXECUTABLE_FILENAME}"
      ${OrIf} $8 == "${PRODUCT_NAME}"
        StrCpy $3 "0"
      ${EndIf}
    ${EndIf}

    !insertmacro customInstallerLog "event=old_uninstaller_diagnosis exit_code=$0 app_running_code=$3 probe_error=$4 probe_file=$5 holder_pid=$7 holder_app=$8 old_dir=$2"

    ; Branch 1: An executable inside $INSTDIR really is still running.
    ${If} $3 == 0
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY _mcode_diag_retry
      Goto _mcode_diag_done
    ${EndIf}

    ; Branch 2: App has exited, but Windows denied permission (ERROR_ACCESS_DENIED = 5).
    ${If} $4 == "5"
      !if "${BUILD_LOCALE}" == "en"
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION \
        "${PRODUCT_NAME} has exited, but Windows denied permission to update files in:$\n$\n\
$2$\n$\n\
Click Cancel and run the installer as Administrator, or reinstall into the default user folder." \
        /SD IDCANCEL IDRETRY _mcode_diag_retry
      !else
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION \
        "${PRODUCT_NAME} 已退出，但当前账户缺少修改安装目录文件的权限：$\n$\n\
$2$\n$\n\
请点击“取消”后以管理员身份运行安装包，或重新安装到默认推荐目录。" \
        /SD IDCANCEL IDRETRY _mcode_diag_retry
      !endif
      Goto _mcode_diag_done
    ${EndIf}

    ; Branch 3: App has exited, but files are held by an external process / security scanner.
    ${If} $8 != ""
      !if "${BUILD_LOCALE}" == "en"
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION \
        "${PRODUCT_NAME} has exited, but $\"$5$\" is currently in use by $\"$8$\" (PID $7):$\n$\n\
$2$\n$\n\
Close that program or wait for security scanning to finish, then click Retry." \
        /SD IDCANCEL IDRETRY _mcode_diag_retry
      !else
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION \
        "${PRODUCT_NAME} 已退出，但安装目录文件（$5）仍被“$8”（PID $7）占用：$\n$\n\
$2$\n$\n\
请关闭占用程序或等待安全软件扫描完成后点击“重试”，或前往官网下载最新版安装包覆盖安装。" \
        /SD IDCANCEL IDRETRY _mcode_diag_retry
      !endif
      Goto _mcode_diag_done
    ${EndIf}

    ; Branch 4: App has exited and core files failed DELETE probe (e.g. sharing/lock violation),
    ; even when Restart Manager could not attribute a specific holder process name.
    ${If} $4 != "0"
      !if "${BUILD_LOCALE}" == "en"
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION \
        "${PRODUCT_NAME} has exited, but files in the installation folder are still locked by another program or security software:$\n$\n\
$2$\n$\n\
Wait briefly or close programs using this folder and click Retry, or reinstall using the latest installer from the official website." \
        /SD IDCANCEL IDRETRY _mcode_diag_retry
      !else
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION \
        "${PRODUCT_NAME} 已退出，但安装目录中的文件仍被其他程序或安全软件占用，暂时无法替换：$\n$\n\
$2$\n$\n\
请稍候或关闭占用该目录的程序后点击“重试”，或前往官网下载最新版安装包覆盖安装。" \
        /SD IDCANCEL IDRETRY _mcode_diag_retry
      !endif
      Goto _mcode_diag_done
    ${EndIf}

    ; Branch 5: App has exited and core files are NOT locked (probe_error=0),
    ; yet old-uninstaller.exe exited with a non-zero code before completing uninstall.
    !if "${BUILD_LOCALE}" == "en"
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION \
      "The previous ${PRODUCT_NAME} uninstaller exited unexpectedly (code: $0) and could not complete the update in:$\n$\n\
$2$\n$\n\
Click Retry, or click Cancel and reinstall using the latest installer from the official website." \
      /SD IDCANCEL IDRETRY _mcode_diag_retry
    !else
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION \
      "${PRODUCT_NAME} 旧版本卸载程序异常退出（错误码：$0），未能完成覆盖更新：$\n$\n\
$2$\n$\n\
请点击“重试”，或点击“取消”后前往官网下载最新版安装包覆盖安装。" \
      /SD IDCANCEL IDRETRY _mcode_diag_retry
    !endif
    Goto _mcode_diag_done

    _mcode_diag_retry:
    StrCpy $MCodeOldUninstallRetryDecision "retry"

    _mcode_diag_done:
    Pop $8
    Pop $7
    Pop $6
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd
!macroend
