; Pure native NSIS stateless user data directory & drive-root guard for Windows installer:
; 1. Block bare drive-root installations/upgrades (e.g. D:\) across both silent and
;    non-silent update/install paths.
; 2. Block new or relocated installations from overlapping with .minimax / .minimax-* / .mavis.
; 3. Before invoking legacy old-uninstaller.exe during an upgrade, perform a shallow
;    read-only native NSIS check (root level + 1st-level non-payload subdirectories,
;    skipping unreadable folders without false errors) and abort with the exact detected
;    data path and migration instructions if colocated user data is found.

!include "LogicLib.nsh"

!macro MCodeShowDriveRootInstallMessage TARGET_DIR
  ${IfNot} ${Silent}
    !if "${BUILD_LOCALE}" == "en"
      MessageBox MB_OK|MB_ICONEXCLAMATION \
        "${PRODUCT_NAME} cannot be installed directly into or updated at a drive root:$\n$\n\
${TARGET_DIR}$\n$\n\
Uninstalling or updating at a drive root risks removing unrelated files on the drive. Please choose a dedicated subfolder such as:$\n\
$LOCALAPPDATA\Programs\${PRODUCT_NAME}" /SD IDOK
    !else
      MessageBox MB_OK|MB_ICONEXCLAMATION \
        "不能将 ${PRODUCT_NAME} 直接安装到磁盘根目录，也无法在磁盘根目录执行覆盖更新：$\n$\n\
${TARGET_DIR}$\n$\n\
直接在磁盘根目录卸载或覆盖更新会危及磁盘上的其他文件。请选择独立的子文件夹进行安装，推荐：$\n\
$LOCALAPPDATA\Programs\${PRODUCT_NAME}" /SD IDOK
    !endif
  ${EndIf}
!macroend

!macro MCodeShowDataDirConflictMessage TARGET_DIR
  ${IfNot} ${Silent}
    !if "${BUILD_LOCALE}" == "en"
      MessageBox MB_OK|MB_ICONEXCLAMATION \
        "The selected installation directory overlaps with a ${PRODUCT_NAME} user data folder (.minimax):$\n$\n\
${TARGET_DIR}$\n$\n\
Installing program files here would mix application binaries with your local data. If an existing installation here contains .minimax, move your data folder to a separate location in Settings -> Data Directory and move .minimax out of this folder as a backup first; otherwise choose a separate installation directory such as:$\n\
$LOCALAPPDATA\Programs\${PRODUCT_NAME}" /SD IDOK
    !else
      MessageBox MB_OK|MB_ICONEXCLAMATION \
        "所选安装目录包含或位于 ${PRODUCT_NAME} 用户数据目录（.minimax）内：$\n$\n\
${TARGET_DIR}$\n$\n\
将程序安装到此位置会导致程序文件与本地数据混放。若该目录为包含 .minimax 的旧安装目录，请先在客户端「设置 → 数据目录」将数据迁移到独立文件夹并将该目录内的 .minimax 移出备份；否则请选择独立的安装目录，推荐：$\n\
$LOCALAPPDATA\Programs\${PRODUCT_NAME}" /SD IDOK
    !endif
  ${EndIf}
!macroend

!macro MCodeShowColocatedUpgradeBlockedMessage OLD_DIR DATA_DIR
  ${IfNot} ${Silent}
    !if "${BUILD_LOCALE}" == "en"
      MessageBox MB_OK|MB_ICONEXCLAMATION \
        "A ${PRODUCT_NAME} local data folder was found inside the existing installation directory:$\n$\n\
Installation directory: ${OLD_DIR}$\n\
Data folder: ${DATA_DIR}$\n$\n\
Upgrading over or manually uninstalling the old version would cause the uninstaller to remove local data inside that folder.$\n$\n\
Do NOT run the uninstaller directly. Before updating:$\n\
1. If this data folder is currently in use, open ${PRODUCT_NAME} and move your data folder to a separate location in Settings -> Data Directory;$\n\
2. Once the new location is active (or if this folder is an old backup or project config folder), move the data folder above out of the installation directory, then run the update again." /SD IDOK
    !else
      MessageBox MB_OK|MB_ICONEXCLAMATION \
        "检测到旧版本安装目录内存在 ${PRODUCT_NAME} 本地数据目录：$\n$\n\
安装目录：${OLD_DIR}$\n\
数据目录：${DATA_DIR}$\n$\n\
直接覆盖更新或手动卸载旧版本会导致卸载程序清除该目录内的本地数据。$\n$\n\
请勿直接运行卸载程序，按以下两步操作后再更新：$\n\
1. 若当前仍在使用该数据目录，请先打开 ${PRODUCT_NAME}，在「设置 → 数据目录」将数据迁移到安装目录以外的独立文件夹；$\n\
2. 确认新位置生效后（或该目录仅为旧备份/项目配置目录），将上述数据目录移出安装目录备份，再重新执行更新。" /SD IDOK
    !endif
  ${EndIf}
!macroend

!ifndef BUILD_UNINSTALLER
  Var /GLOBAL MCodeDetectedDataDirPath
!endif

!macro customDataDirInstallerFunctions

  Function MCodeIsPreservedDataEntry
    Exch $R0
    Push $R1
    Push $R2

    StrCmp $R0 ".minimax" _mcode_preserved_yes
    StrCmp $R0 ".mavis" _mcode_preserved_yes
    StrLen $R2 $R0
    ${If} $R2 >= 10
      StrCpy $R1 $R0 9
      StrCmp $R1 ".minimax-" _mcode_preserved_yes
    ${EndIf}

    StrCpy $R0 "0"
    Goto _mcode_preserved_done

    _mcode_preserved_yes:
    StrCpy $R0 "1"

    _mcode_preserved_done:
    Pop $R2
    Pop $R1
    Exch $R0
  FunctionEnd

  Function MCodeIsSkippedPayloadDir
    Exch $R0
    Push $R1

    StrCmp $R0 "resources" _mcode_payload_yes
    StrCmp $R0 "locales" _mcode_payload_yes
    StrCmp $R0 "swiftshader" _mcode_payload_yes
    StrCpy $R1 $R0 4
    StrCmp $R1 ".mc-" _mcode_payload_yes

    StrCpy $R0 "0"
    Goto _mcode_payload_done

    _mcode_payload_yes:
    StrCpy $R0 "1"

    _mcode_payload_done:
    Pop $R1
    Exch $R0
  FunctionEnd

  ; Checks whether directory $0 directly contains .minimax, .mavis, or .minimax-*
  ; using pure built-in NSIS instructions (single level only, zero recursion).
  ; Stack in: dirPath (no trailing slash). Stack out: matched directory path or "".
  Function MCodeFindDirectPreservedChild
    Exch $0
    Push $1
    Push $2
    Push $3

    StrCpy $3 ""

    ${If} ${FileExists} "$0\.minimax\*.*"
      StrCpy $3 "$0\.minimax"
      Goto _mcode_direct_preserved_done
    ${EndIf}

    ${If} ${FileExists} "$0\.mavis\*.*"
      StrCpy $3 "$0\.mavis"
      Goto _mcode_direct_preserved_done
    ${EndIf}

    ClearErrors
    FindFirst $1 $2 "$0\.minimax-*"
    _mcode_direct_preserved_loop:
      StrCmp $2 "" _mcode_direct_preserved_close
      Push "$2"
      Call MCodeIsPreservedDataEntry
      Pop $3
      ${If} $3 == "1"
      ${AndIf} ${FileExists} "$0\$2\*.*"
        StrCpy $3 "$0\$2"
        Goto _mcode_direct_preserved_close
      ${EndIf}
      StrCpy $3 ""
      FindNext $1 $2
      Goto _mcode_direct_preserved_loop

    _mcode_direct_preserved_close:
    FindClose $1
    ClearErrors

    _mcode_direct_preserved_done:
    StrCpy $0 $3
    Pop $3
    Pop $2
    Pop $1
    Exch $0
  FunctionEnd

  ; Shallow native read-only check for colocated user data inside $0:
  ; inspects $0 itself (level 0) and 1st-level non-payload subdirectories (level 1),
  ; skipping packaged folders (resources, locales, swiftshader, .mc-*) and ignoring
  ; unreadable folders so unrelated permission-restricted siblings never block upgrades.
  ; Stack in: normalized dirPath (no trailing slash). Stack out: matched path or "".
  Function MCodeFindColocatedDataDir
    Exch $0
    Push $1
    Push $2
    Push $3
    Push $4

    Push "$0"
    Call MCodeFindDirectPreservedChild
    Pop $1
    ${If} $1 != ""
      Goto _mcode_find_coloc_done
    ${EndIf}

    ClearErrors
    FindFirst $2 $3 "$0\*"
    _mcode_find_coloc_loop:
      StrCmp $3 "" _mcode_find_coloc_close
      ${If} $3 != "."
      ${AndIf} $3 != ".."
        Push "$3"
        Call MCodeIsSkippedPayloadDir
        Pop $4
        ${If} $4 == "0"
        ${AndIf} ${FileExists} "$0\$3\*.*"
          Push "$0\$3"
          Call MCodeFindDirectPreservedChild
          Pop $1
          ${If} $1 != ""
            Goto _mcode_find_coloc_close
          ${EndIf}
        ${EndIf}
      ${EndIf}
      FindNext $2 $3
      Goto _mcode_find_coloc_loop

    _mcode_find_coloc_close:
    FindClose $2
    ClearErrors

    _mcode_find_coloc_done:
    StrCpy $0 $1
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Exch $0
  FunctionEnd

  ; Inspects path segments: returns "self" if the final segment itself is a
  ; preserved data dir (.minimax / .minimax-* / .mavis), "ancestor" if an outer
  ; segment is one, or "0" otherwise.
  Function MCodeClassifyPathDataSegment
    Exch $0
    Push $1
    Push $2
    Push $3
    Push $4
    Push $5

    Push $0
    Call MCodeNormalizeWin32DirPath
    Pop $0

    StrCpy $1 0
    StrLen $2 $0
    StrCpy $3 ""
    StrCpy $5 "0"

    ${DoWhile} $1 < $2
      StrCpy $4 $0 1 $1
      ${If} $4 == "\"
        ${If} $3 != ""
          Push $3
          Call MCodeIsPreservedDataEntry
          Pop $4
          ${If} $4 == "1"
            StrCpy $5 "ancestor"
          ${EndIf}
          StrCpy $3 ""
        ${EndIf}
      ${Else}
        StrCpy $3 "$3$4"
      ${EndIf}
      IntOp $1 $1 + 1
    ${Loop}

    ${If} $3 != ""
      Push $3
      Call MCodeIsPreservedDataEntry
      Pop $4
      ${If} $4 == "1"
        StrCpy $5 "self"
      ${EndIf}
    ${EndIf}

    StrCpy $0 $5
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Exch $0
  FunctionEnd

  ; Returns "1" when candidate path matches existing HKCU (or HKLM in all-users mode) InstallLocation.
  Function MCodeIsExistingInstallLocation
    Exch $0
    Push $1

    Push $0
    Call MCodeNormalizeWin32DirPath
    Pop $0

    SetRegView 64
    ReadRegStr $1 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
    ${If} $1 != ""
      Push $1
      Call MCodeNormalizeWin32DirPath
      Pop $1
      ${If} $0 == $1
        StrCpy $0 "1"
        Goto _mcode_existing_loc_done
      ${EndIf}
    ${EndIf}

    ${If} $installMode == "all"
      ReadRegStr $1 HKLM "${INSTALL_REGISTRY_KEY}" "InstallLocation"
      ${If} $1 != ""
        Push $1
        Call MCodeNormalizeWin32DirPath
        Pop $1
        ${If} $0 == $1
          StrCpy $0 "1"
          Goto _mcode_existing_loc_done
        ${EndIf}
      ${EndIf}
    ${EndIf}

    StrCpy $0 "0"

    _mcode_existing_loc_done:
    Pop $1
    Exch $0
  FunctionEnd

  ; Computes the effective target directory that assistedInstaller.nsh instFilesPre
  ; will produce when leaving the Directory page.
  Function MCodeResolveAssistedTargetDir
    Exch $0
    Push $1
    Push $2
    Push $3
    Push $4

    Push $0
    Call MCodeNormalizeWin32DirPath
    Pop $0

    ${IfNot} ${isUpdated}
      StrLen $1 $0
      StrLen $2 "${APP_FILENAME}"
      StrCpy $4 "0"
      ${If} $2 > 0
      ${AndIf} $1 >= $2
        IntOp $1 $1 - $2
        StrCpy $3 0
        ${DoWhile} $3 <= $1
          StrCpy $4 $0 $2 $3
          ${If} $4 == "${APP_FILENAME}"
            StrCpy $4 "1"
            ${ExitDo}
          ${EndIf}
          StrCpy $4 "0"
          IntOp $3 $3 + 1
        ${Loop}
      ${EndIf}
      ${If} $4 == "0"
        StrCpy $0 "$0\${APP_FILENAME}"
        Push $0
        Call MCodeNormalizeWin32DirPath
        Pop $0
      ${EndIf}
    ${EndIf}

    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Exch $0
  FunctionEnd

  ; Validates whether a candidate $INSTDIR is safe with respect to drive roots and user data.
  ; Sets $MCodeDetectedDataDirPath when colocated user data is found.
  ; Returns "0" when safe, or a rejection reason:
  ; - "drive_root": candidate is empty or a bare drive root (e.g. D:\)
  ; - "is_data_dir": candidate itself is .minimax / .minimax-* / .mavis
  ; - "inside_data_dir": new/relocated install nested inside a data directory
  ; - "contains_data_dir": target folder contains user data (.minimax / .minimax-* / .mavis)
  Function MCodeValidateInstallDirDataSafety
    Exch $0
    Push $1
    Push $2

    StrCpy $MCodeDetectedDataDirPath ""

    Push $0
    Call MCodeNormalizeWin32DirPath
    Pop $0

    StrLen $1 $0
    ${If} $1 <= 3
      StrCpy $0 "drive_root"
      Goto _mcode_validate_data_done
    ${EndIf}

    Push $0
    Call MCodeClassifyPathDataSegment
    Pop $1
    ${If} $1 == "self"
      StrCpy $0 "is_data_dir"
      Goto _mcode_validate_data_done
    ${EndIf}
    ${If} $1 == "ancestor"
      Push $0
      Call MCodeIsExistingInstallLocation
      Pop $2
      ${If} $2 != "1"
        StrCpy $0 "inside_data_dir"
        Goto _mcode_validate_data_done
      ${EndIf}
    ${EndIf}

    Push $0
    Call MCodeFindColocatedDataDir
    Pop $2
    ${If} $2 != ""
      StrCpy $MCodeDetectedDataDirPath $2
      StrCpy $0 "contains_data_dir"
      Goto _mcode_validate_data_done
    ${EndIf}

    StrCpy $0 "0"

    _mcode_validate_data_done:
    Pop $2
    Pop $1
    Exch $0
  FunctionEnd

  ; Invoked from customInit for all runs that bypass the Directory page:
  ; silent installs/updates (/S, /s, /D=) and non-silent updates (--updated,
  ; such as explicit 'Update and Restart').
  Function MCodeCheckInitInstallDirSafety
    Push $R0

    ${If} ${Silent}
    ${OrIf} ${isUpdated}
      Push "$INSTDIR"
      Call MCodeValidateInstallDirDataSafety
      Pop $R0
      ${If} $R0 != "0"
        !insertmacro MavisInstallerTrace "event=install_dir_rejected reason=$R0 install_dir=$INSTDIR data_dir=$MCodeDetectedDataDirPath"
        ${If} $R0 == "drive_root"
          !insertmacro MCodeShowDriveRootInstallMessage "$INSTDIR"
        ${ElseIf} $R0 == "contains_data_dir"
          !insertmacro MCodeShowColocatedUpgradeBlockedMessage "$INSTDIR" "$MCodeDetectedDataDirPath"
        ${Else}
          !insertmacro MCodeShowDataDirConflictMessage "$INSTDIR"
        ${EndIf}
        SetErrorLevel 2
        Quit
      ${EndIf}
    ${EndIf}

    Pop $R0
  FunctionEnd

  ; Stateless read-only guard invoked right before legacy old-uninstaller.exe.
  ; Blocks invoking old-uninstaller.exe on a bare drive root (e.g. D:\) or when
  ; the existing installation directory contains user data (.minimax / .minimax-* / .mavis),
  ; showing the exact detected path and migration steps in non-silent runs.
  Function MCodeGuardColocatedUserDataBeforeOldUninstall
    Exch $0
    Push $1
    Push $2
    Push $3

    IfErrors 0 +3
      StrCpy $3 1
      Goto +2
    StrCpy $3 0
    ClearErrors

    Push $0
    Call MCodeNormalizeWin32DirPath
    Pop $0

    ${If} $0 == ""
      Goto _mcode_guard_coloc_done
    ${EndIf}

    StrLen $1 $0
    ${If} $1 <= 3
      !insertmacro customInstallerLog "event=old_uninstaller_blocked_drive_root old_dir=$0"
      !insertmacro MCodeShowDriveRootInstallMessage "$0"
      SetErrorLevel 2
      Quit
    ${EndIf}

    Push "$0"
    Call MCodeFindColocatedDataDir
    Pop $2
    ${If} $2 != ""
      !insertmacro customInstallerLog "event=old_uninstaller_blocked_colocated_data old_dir=$0 data_dir=$2"
      !insertmacro MCodeShowColocatedUpgradeBlockedMessage "$0" "$2"
      SetErrorLevel 2
      Quit
    ${EndIf}

    _mcode_guard_coloc_done:
    StrCmp $3 1 0 +3
      SetErrors
      Goto +2
    ClearErrors
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd
!macroend
