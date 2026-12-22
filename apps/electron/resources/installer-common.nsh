; Custom NSIS script for MiniMax Code
;
; Note: User data directory is NO LONGER deleted on uninstall
; Reason: Windows upgrade process runs uninstall first, which would cause user project data loss
; User data directory: %USERPROFILE%\.minimax (with .mavis as junction/symlink)

!include "file-associations.nsh"
!include "installer-diagnostics.nsh"
!include "installer-legacy-pptx.nsh"
!include "installer-data-dir.nsh"
!include "installer-old-uninstall.nsh"

!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!macro preInit
  ; NSIS' built-in /S flag is case-sensitive. Accept lowercase /s as a
  ; compatibility alias for enterprise deployment scripts that normalize flags.
  ${GetParameters} $R0
  ${GetOptions} $R0 "/s" $R1
  ${IfNot} ${Errors}
    SetSilent silent
  ${EndIf}
  ClearErrors

  ; Fix: perMachine=false uses sanitizedName (@mmx-agentelectron)
  ; instead of productName. Override $INSTDIR to use productName.
  ; See: https://github.com/electron-userland/electron-builder/issues/4070
  ;
  ; Preserve user-chosen install location across auto-updates:
  ; read existing registry value first; only fall back to the default path
  ; when no previous installation is found (fresh install).
  ;
  ; /D= support (Lenovo silent install): NSIS sets $INSTDIR from /D= before
  ; .onInit runs. We must detect /D= and skip our override so the caller-
  ; specified path is honoured.  Command: app.exe /S /D=E:\SW
  SetRegView 64

  ; Save original $INSTDIR — already set by NSIS from /D= or InstallDir default
  StrCpy $R9 "$INSTDIR"

  ; Our standard per-user default
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCT_NAME}"

  ; --- Detect "/D=" in $CMDLINE (3-char substring scan) ---
  ; NSIS /D= is officially case-sensitive (uppercase) but we accept both cases.
  StrCpy $R8 "0"
  StrLen $R4 $CMDLINE
  IntCmp $R4 3 _preInit_scanEnd _preInit_scanEnd 0
  IntOp $R4 $R4 - 3
  StrCpy $R2 0
  _preInit_scanLoop:
    StrCpy $R3 $CMDLINE 3 $R2
    StrCmp $R3 "/D=" _preInit_foundD 0
    StrCmp $R3 "/d=" _preInit_foundD 0
    IntOp $R2 $R2 + 1
    IntCmp $R2 $R4 _preInit_scanLoop _preInit_scanLoop _preInit_scanEnd
  _preInit_foundD:
    StrCpy $R8 "1"
  _preInit_scanEnd:

  ${If} $R8 == "1"
    ; /D= was specified — restore the NSIS-parsed path, skip registry override
    StrCpy $INSTDIR $R9
  ${Else}
    ; Normal flow: check registry for existing per-user install location
    ReadRegStr $R0 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
    ${If} $R0 != ""
      StrCpy $INSTDIR $R0
    ${EndIf}
  ${EndIf}
!macroend

!macro customInit
  ; Windows ships one installer per architecture (nsis.buildUniversalInstaller=false).
  ; An arm64-only package on an x64 machine leaves packageArch empty in
  ; extractAppPackage.nsh and would "succeed" without copying any app files, so
  ; stop before touching the existing installation. Silent runs (auto-update,
  ; enterprise deployment) skip the dialog via /SD and exit with a non-zero code.
  !ifdef APP_ARM64
    !ifndef APP_64
      ${IfNot} ${IsNativeARM64}
        !insertmacro MavisInstallerTrace "event=installer_arch_mismatch package=arm64"
        ; BUILD_LOCALE is defined by installer-zh.nsh / installer-en.nsh wrappers
        !if "${BUILD_LOCALE}" == "en"
        MessageBox MB_OK|MB_ICONSTOP \
          "This installer is for Windows (ARM64) devices only.$\n$\n\
Please download the Windows (64-bit) installer of ${PRODUCT_NAME}." /SD IDOK
        !else
        MessageBox MB_OK|MB_ICONSTOP \
          "此安装包仅适用于 Windows（ARM64）设备。$\n$\n\
请下载 ${PRODUCT_NAME} 的 Windows（64 位）安装包。" /SD IDOK
        !endif
        SetErrorLevel 2
        Quit
      ${EndIf}
    !endif
  !endif

  ; Silent runs (/S, /s, /D=) and in-place updates (--updated, including explicit
  ; 'Update and Restart') bypass the Directory page, so validate $INSTDIR up front.
  ; Interactive non-update runs proceed to the wizard so users can choose a safe
  ; directory; customDirectoryPageLeave validates before leaving the Directory page.
  Call MCodeCheckInitInstallDirSafety
!macroend

!macro customInstall
  !insertmacro MCodeRegisterFileHandlers
  ; Ensure registry reflects the final (possibly user-chosen) install directory.
  ; Moved from preInit so that $INSTDIR is already resolved — either from the
  ; directory picker (fresh install) or the /S silent-mode default (auto-update).
  SetRegView 64
  WriteRegExpandStr HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation "$INSTDIR"
  WriteRegExpandStr HKCU "${INSTALL_REGISTRY_KEY}" UninstallString '"$INSTDIR\${UNINSTALL_FILENAME}" /currentuser'
  WriteRegExpandStr HKCU "${INSTALL_REGISTRY_KEY}" QuietUninstallString '"$INSTDIR\${UNINSTALL_FILENAME}" /currentuser /S'

  ; CreateShortCut sets the .lnk working directory from $OUTDIR.
  SetOutPath "$INSTDIR"

  ; keepShortcuts=true skips addStartMenuLink on in-place upgrades, leaving a
  ; pre-existing Start Menu .lnk pointed at an older install copy. Refresh only
  ; when present so a user-deleted Start Menu shortcut stays deleted.
  ${If} $keepShortcuts == "true"
  ${AndIf} ${FileExists} "$newStartMenuLink"
    CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
    ClearErrors
  ${EndIf}

  ; --- Desktop shortcut ---
  ; Always create/overwrite the desktop shortcut after install or update.
  ; Electron-builder's silent update mode (isUpdated=true) does NOT recreate
  ; shortcuts, so stale or missing shortcuts would persist without this fix.
  CreateShortCut "$DESKTOP\${PRODUCT_NAME}.lnk" "$INSTDIR\${PRODUCT_NAME}.exe"
  ClearErrors

  ; installSection.nsh defaults $launchLink to $newStartMenuLink when present;
  ; target $appExe directly so post-install/update relaunch never indirects
  ; through a stale, read-only, or all-users shortcut (AUMI is set in main).
  StrCpy $launchLink "$appExe"

  ; --- Windows Firewall rules (best-effort) ---
  ; Allow the Electron app to accept inbound TCP connections on localhost for
  ; the in-process local runtime endpoint used by CLI attach.
  ;
  ; Requires admin privileges — if the installer is not elevated, the commands
  ; fail silently and the Electron runtime fallback handles it on first launch.

  ; Delete-then-add pattern keeps rules idempotent across upgrades.
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="${PRODUCT_NAME} - Core"'
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="${PRODUCT_NAME} - Core" dir=in action=allow program="$INSTDIR\${PRODUCT_NAME}.exe" enable=yes profile=any protocol=tcp'

  ; --- Auto-launch after Lenovo quick-install only ---
  ; Only launch when: (1) silent mode, (2) the caller used /D=, and
  ; (3) this is NOT an auto-update (no --updated).
  ; Generic silent installs stay silent for store certification.
  IfSilent 0 _skip_autolaunch
    StrCmp $R8 "1" 0 _skip_autolaunch
    StrCpy $R8 "0"
    StrLen $R4 $CMDLINE
    IntCmp $R4 9 _autolaunch_scanEnd _autolaunch_scanEnd 0
    IntOp $R4 $R4 - 9
    StrCpy $R2 0
    _autolaunch_scanLoop:
      StrCpy $R3 $CMDLINE 9 $R2
      StrCmp $R3 "--updated" _autolaunch_foundUpdated 0
      IntOp $R2 $R2 + 1
      IntCmp $R2 $R4 _autolaunch_scanLoop _autolaunch_scanLoop _autolaunch_scanEnd
    _autolaunch_foundUpdated:
      StrCpy $R8 "1"
    _autolaunch_scanEnd:
    StrCmp $R8 "1" _skip_autolaunch
      Exec '"$INSTDIR\${PRODUCT_NAME}.exe"'
  _skip_autolaunch:
!macroend

!macro customUnInstall
  ; An auto-update runs the previous uninstaller before installing the new
  ; version. Keep the broker service and protected files intact in that path.
  ${IfNot} ${isUpdated}
    ; extraResources copies the source resources directory under resources\resources.
    ; APP_ARM64 only means the installer contains an ARM64 payload; a universal
    ; installer also defines it on x64. afterPack keeps only the installed app
    ; architecture, so select the helper that is actually present. This also
    ; handles an x64-only package running under emulation on ARM64 Windows.
    StrCpy $R8 "$INSTDIR\resources\resources\abe-broker\win32-x64\MiniMax Code.exe"
    IfFileExists "$R8" abeBrokerCleanupRun 0
    StrCpy $R8 "$INSTDIR\resources\resources\abe-broker\win32-arm64\MiniMax Code.exe"
    IfFileExists "$R8" 0 abeBrokerCleanupDone
    abeBrokerCleanupRun:
    nsExec::ExecToLog '"$R8" --uninstall'
    Pop $R9
    StrCmp $R9 "0" abeBrokerCleanupDone
    !insertmacro customInstallerLog "ABE broker cleanup pending (result: $R9); continuing desktop app uninstall."
    abeBrokerCleanupDone:
  ${EndIf}

  !insertmacro MCodeUnregisterFileTypes
  ; Remove sentinel files (current .minimax plus legacy compatibility path)
  Delete "$PROFILE\.minimax\.electron-installed"
  Delete "$PROFILE\.mavis\.electron-installed"
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="${PRODUCT_NAME} - Core"'
  ; Remove ~/.minimax/bin and legacy ~/.mavis/bin from user PATH (handles both trailing semicolon and end-of-string)
  nsExec::ExecToLog 'powershell -NoProfile -Command "$$p=[Environment]::GetEnvironmentVariable(\"Path\",\"User\"); if($$p){$$bins=@(\"$$env:USERPROFILE\.minimax\bin\",\"$$env:USERPROFILE\.mavis\bin\"); $$n=($$p.Split(\";\") | Where-Object {$$bins -notcontains $$_}) -join \";\"; if($$n -ne $$p){[Environment]::SetEnvironmentVariable(\"Path\",$$n,\"User\")}}"'
!macroend

; =============================================================================
; Directory path validation
; =============================================================================
; MUI_DIRECTORYPAGE_VERIFYONLEAVE (DirVerify leave) keeps the Install button
; clickable so invalid drives, low disk space, and privileged folders can all
; be rejected with a clear prompt in the Directory page LEAVE callback.
; Calling Abort inside .onVerifyInstDir does NOT block page navigation when
; DirVerify leave is active, and .onVerifyInstDir still fires on every
; keystroke, so validation must run in customDirectoryPageLeave instead.
!define MUI_DIRECTORYPAGE_VERIFYONLEAVE

!macro _MCodeRejectIfUnderProtectedPrefix PREFIX
  StrCpy $R3 "${PREFIX}"
  ${Do}
    StrLen $R2 $R3
    ${If} $R2 <= 3
      ${ExitDo}
    ${EndIf}
    StrCpy $R4 $R3 1 -1
    ${If} $R4 == "\"
    ${OrIf} $R4 == "/"
      StrCpy $R3 $R3 -1
    ${Else}
      ${ExitDo}
    ${EndIf}
  ${Loop}
  ${If} $R2 > 0
    StrCpy $R1 "$INSTDIR" $R2
    ${If} $R1 == $R3
      StrCpy $R4 "$INSTDIR" 1 $R2
      ${If} $R4 == ""
      ${OrIf} $R4 == "\"
      ${OrIf} $R4 == "/"
        Goto _elevated_warning
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro customDirectoryPageLeave
  ; Skip for silent installs (auto-updates don't show any pages)
  IfSilent _verify_done

  GetInstDirError $R0
  ${If} $R0 == 1
    !insertmacro MavisInstallerTrace "event=install_dir_rejected reason=invalid_dir install_dir=$INSTDIR"
    !if "${BUILD_LOCALE}" == "en"
    MessageBox MB_OK|MB_ICONEXCLAMATION \
      "The selected installation directory is invalid or unavailable:$\n$\n\
$INSTDIR$\n$\n\
Please choose a valid folder." /SD IDOK
    !else
    MessageBox MB_OK|MB_ICONEXCLAMATION \
      "所选安装目录无效或不可用：$\n$\n\
$INSTDIR$\n$\n\
请重新选择有效的安装目录。" /SD IDOK
    !endif
    Abort
  ${EndIf}

  ${If} $R0 == 2
    !insertmacro MavisInstallerTrace "event=install_dir_rejected reason=insufficient_space install_dir=$INSTDIR"
    !if "${BUILD_LOCALE}" == "en"
    MessageBox MB_OK|MB_ICONEXCLAMATION \
      "There is not enough free disk space in the selected directory:$\n$\n\
$INSTDIR$\n$\n\
Please free up disk space or choose another drive." /SD IDOK
    !else
    MessageBox MB_OK|MB_ICONEXCLAMATION \
      "所选安装目录所在磁盘可用空间不足：$\n$\n\
$INSTDIR$\n$\n\
请清理磁盘空间或选择其他磁盘目录。" /SD IDOK
    !endif
    Abort
  ${EndIf}

  ; --- Check if $INSTDIR is equal to or inside known elevated system paths ---
  !insertmacro _MCodeRejectIfUnderProtectedPrefix "$PROGRAMFILES64"
  !insertmacro _MCodeRejectIfUnderProtectedPrefix "$PROGRAMFILES"
  !insertmacro _MCodeRejectIfUnderProtectedPrefix "$WINDIR"
  ReadEnvStr $R5 ProgramData
  !insertmacro _MCodeRejectIfUnderProtectedPrefix "$R5"

  ; --- Block drive-root targets and mixing installations with user data (.minimax / .mavis) ---
  Push "$INSTDIR"
  Call MCodeResolveAssistedTargetDir
  Pop $R5
  Push "$R5"
  Call MCodeValidateInstallDirDataSafety
  Pop $R0
  ${If} $R0 != "0"
    !insertmacro MavisInstallerTrace "event=install_dir_rejected reason=$R0 install_dir=$R5 data_dir=$MCodeDetectedDataDirPath"
    ${If} $R0 == "drive_root"
      !insertmacro MCodeShowDriveRootInstallMessage "$R5"
    ${Else}
      !insertmacro MCodeShowDataDirConflictMessage "$R5"
    ${EndIf}
    Abort
  ${EndIf}

  ; Path is fine — allow
  Goto _verify_done

  _elevated_warning:
    !insertmacro MavisInstallerTrace "event=install_dir_rejected reason=elevated_path install_dir=$INSTDIR"
    ; BUILD_LOCALE is defined by installer-zh.nsh / installer-en.nsh wrappers
    !if "${BUILD_LOCALE}" == "en"
    MessageBox MB_OK|MB_ICONEXCLAMATION \
      "The selected directory requires administrator privileges.$\n\
Installing here may fail and will prevent auto-updates from working.$\n$\n\
Please choose a different directory. Recommended:$\n\
$LOCALAPPDATA\Programs\${PRODUCT_NAME}" /SD IDOK
    !else
    MessageBox MB_OK|MB_ICONEXCLAMATION \
      "您选择的安装目录需要管理员权限，安装到此目录可能会失败，并会导致后续自动更新无法正常进行。$\n$\n\
请选择其他安装目录，推荐：$\n\
$LOCALAPPDATA\Programs\${PRODUCT_NAME}" /SD IDOK
    !endif
    ; Block installation to privileged directories — user must choose another path
    Abort

  _verify_done:
!macroend
