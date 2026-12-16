; Clean up legacy v3.1.0-v3.1.4 PPTX runtime directories before invoking the
; existing uninstaller during an upgrade.
;
; v3.1.0-v3.1.4 packaged the PPTX WASM runtime under
; resources\resources\pptx-core\<64-char sha256>\..., producing file paths
; exceeding Win32 MAX_PATH (259 chars) even under default per-user install
; directories. Both un.atomicRMDir (--updated) and RMDir /r (manual uninstall)
; use legacy Win32 paths without \\?\, so upgrades abort with exit code 2 while
; manual uninstalls silently leave the 64-hex directory behind to break every
; subsequent upgrade.

!include "LogicLib.nsh"

!macro customBeforeOldUninstall OLD_INSTALL_DIR
  Push "${OLD_INSTALL_DIR}"
  Call MCodeCleanupLegacyPptxCore
!macroend

!macro customInstallerFunctions
  ; Returns "1" on stack when input is strictly 64 ASCII hexadecimal characters.
  Function MCodeIs64HexString
    Exch $0
    Push $1
    Push $2
    Push $3

    StrLen $1 $0
    ${If} $1 != 64
      StrCpy $0 "0"
      Goto _mcode_hex_done
    ${EndIf}

    StrCpy $2 0
    _mcode_hex_loop:
      ${If} $2 >= 64
        StrCpy $0 "1"
        Goto _mcode_hex_done
      ${EndIf}
      StrCpy $3 $0 1 $2
      StrCmpS $3 "0" _mcode_hex_next
      StrCmpS $3 "1" _mcode_hex_next
      StrCmpS $3 "2" _mcode_hex_next
      StrCmpS $3 "3" _mcode_hex_next
      StrCmpS $3 "4" _mcode_hex_next
      StrCmpS $3 "5" _mcode_hex_next
      StrCmpS $3 "6" _mcode_hex_next
      StrCmpS $3 "7" _mcode_hex_next
      StrCmpS $3 "8" _mcode_hex_next
      StrCmpS $3 "9" _mcode_hex_next
      StrCmpS $3 "a" _mcode_hex_next
      StrCmpS $3 "b" _mcode_hex_next
      StrCmpS $3 "c" _mcode_hex_next
      StrCmpS $3 "d" _mcode_hex_next
      StrCmpS $3 "e" _mcode_hex_next
      StrCmpS $3 "f" _mcode_hex_next
      StrCmpS $3 "A" _mcode_hex_next
      StrCmpS $3 "B" _mcode_hex_next
      StrCmpS $3 "C" _mcode_hex_next
      StrCmpS $3 "D" _mcode_hex_next
      StrCmpS $3 "E" _mcode_hex_next
      StrCmpS $3 "F" _mcode_hex_next
      StrCpy $0 "0"
      Goto _mcode_hex_done
      _mcode_hex_next:
      IntOp $2 $2 + 1
      Goto _mcode_hex_loop

    _mcode_hex_done:
    Pop $3
    Pop $2
    Pop $1
    Exch $0
  FunctionEnd

  ; Strip surrounding quotes and non-root trailing slashes, then convert an
  ; absolute drive or UNC path into its \\?\ extended-length Win32 form.
  ; Returns "" for empty, relative, or device paths.
  Function MCodeToExtendedWin32Path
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

    _mcode_ext_trim_loop:
      StrLen $1 $0
      ${If} $1 > 3
        StrCpy $2 $0 1 -1
        ${If} $2 == "\"
        ${OrIf} $2 == "/"
          StrCpy $0 $0 -1
          Goto _mcode_ext_trim_loop
        ${EndIf}
      ${EndIf}

    StrCpy $2 $0 4
    ${If} $2 == "\\?\"
      Goto _mcode_ext_done
    ${EndIf}
    ${If} $2 == "\\.\"
      StrCpy $0 ""
      Goto _mcode_ext_done
    ${EndIf}

    StrLen $1 $0
    ${If} $1 >= 3
      StrCpy $2 $0 1 1
      StrCpy $3 $0 1 2
      ${If} $2 == ":"
      ${AndIf} $3 == "\"
        StrCpy $0 "\\?\$0"
        Goto _mcode_ext_done
      ${EndIf}
    ${EndIf}

    ${If} $1 >= 5
      StrCpy $2 $0 2
      StrCpy $3 $0 1 2
      ${If} $2 == "\\"
      ${AndIf} $3 != "\"
      ${AndIf} $3 != "?"
      ${AndIf} $3 != "."
        StrCpy $2 $0 "" 2
        StrCpy $0 "\\?\UNC\$2"
        Goto _mcode_ext_done
      ${EndIf}
    ${EndIf}

    StrCpy $0 ""

    _mcode_ext_done:
    Pop $3
    Pop $2
    Pop $1
    Exch $0
  FunctionEnd

  ; Returns "1" iff the extended path exists, is a directory, and is NOT a
  ; reparse point (junction / symlink).
  Function MCodeIsNonReparseDirectory
    Exch $0
    Push $1
    Push $2

    System::Call 'kernel32::GetFileAttributesW(w r0) i.r1'
    ${If} $1 == -1
      StrCpy $0 "0"
      Goto _mcode_non_reparse_done
    ${EndIf}
    IntOp $2 $1 & 0x10
    ${If} $2 == 0
      StrCpy $0 "0"
      Goto _mcode_non_reparse_done
    ${EndIf}
    IntOp $2 $1 & 0x400
    ${If} $2 != 0
      StrCpy $0 "0"
      Goto _mcode_non_reparse_done
    ${EndIf}
    StrCpy $0 "1"

    _mcode_non_reparse_done:
    Pop $2
    Pop $1
    Exch $0
  FunctionEnd

  ; Recursively delete a \\?\ path using Win32 wide APIs. Reparse-point
  ; directories are removed directly without traversing into their targets.
  ; Returns "1" when the path is removed (or already absent), "0" on failure.
  Function MCodeRemoveLongPathTree
    Exch $0
    Push $1
    Push $2
    Push $3
    Push $4
    Push $5
    Push $6

    System::Call 'kernel32::GetFileAttributesW(w r0) i.r1'
    ${If} $1 == -1
      StrCpy $0 "1"
      Goto _mcode_rm_tree_done
    ${EndIf}

    IntOp $2 $1 & 0x10
    ${If} $2 == 0
      IntOp $2 $1 & 0x1
      ${If} $2 != 0
        System::Call 'kernel32::SetFileAttributesW(w r0, i 0x80) i.r5'
      ${EndIf}
      System::Call 'kernel32::DeleteFileW(w r0) i.r5'
      ${If} $5 != 0
        StrCpy $0 "1"
      ${Else}
        StrCpy $0 "0"
      ${EndIf}
      Goto _mcode_rm_tree_done
    ${EndIf}

    ; Regular directory (not a junction/symlink): collect children, close
    ; handle and buffer first, then recurse so no directory handle stays open.
    IntOp $2 $1 & 0x400
    ${If} $2 == 0
      System::Alloc 592
      Pop $6
      ${If} $6 == 0
        StrCpy $0 "0"
        Goto _mcode_rm_tree_done
      ${EndIf}
      Push ""
      System::Call 'kernel32::FindFirstFileW(w "$0\*", p r6) p.r1'
      ${If} $1 != -1
        _mcode_rm_scan_loop:
          IntOp $3 $6 + 44
          System::Call '*$3(&w260 .r4)'
          ${If} $4 != "."
          ${AndIf} $4 != ".."
          ${AndIf} $4 != ""
            Push $4
          ${EndIf}
          System::Call 'kernel32::FindNextFileW(p r1, p r6) i.r5'
          ${If} $5 != 0
            Goto _mcode_rm_scan_loop
          ${EndIf}
        System::Call 'kernel32::FindClose(p r1) i.r5'
      ${EndIf}
      System::Free $6

      _mcode_rm_child_loop:
        Pop $4
        ${If} $4 != ""
          Push "$0\$4"
          Call MCodeRemoveLongPathTree
          Pop $5
          Goto _mcode_rm_child_loop
        ${EndIf}
    ${EndIf}

    System::Call 'kernel32::GetFileAttributesW(w r0) i.r1'
    ${If} $1 == -1
      StrCpy $0 "1"
      Goto _mcode_rm_tree_done
    ${EndIf}
    IntOp $2 $1 & 0x1
    ${If} $2 != 0
      System::Call 'kernel32::SetFileAttributesW(w r0, i 0x10) i.r5'
    ${EndIf}
    System::Call 'kernel32::RemoveDirectoryW(w r0) i.r5'
    ${If} $5 != 0
      StrCpy $0 "1"
    ${Else}
      StrCpy $0 "0"
    ${EndIf}

    _mcode_rm_tree_done:
    Pop $6
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Exch $0
  FunctionEnd

  ; Best-effort cleanup of <oldInstallDir>\resources\resources\pptx-core\<64hex>.
  ; Preserves all registers, stack, and the incoming NSIS error flag.
  Function MCodeCleanupLegacyPptxCore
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

    Push $0
    Call MCodeToExtendedWin32Path
    Pop $0
    ${If} $0 == ""
      Goto _mcode_pptx_cleanup_done
    ${EndIf}

    ; Refuse to traverse reparse points at the install root or any segment
    ; leading to resources\resources\pptx-core.
    Push $0
    Call MCodeIsNonReparseDirectory
    Pop $5
    ${If} $5 != "1"
      Goto _mcode_pptx_cleanup_done
    ${EndIf}

    StrCpy $0 "$0\resources"
    Push $0
    Call MCodeIsNonReparseDirectory
    Pop $5
    ${If} $5 != "1"
      Goto _mcode_pptx_cleanup_done
    ${EndIf}

    StrCpy $0 "$0\resources"
    Push $0
    Call MCodeIsNonReparseDirectory
    Pop $5
    ${If} $5 != "1"
      Goto _mcode_pptx_cleanup_done
    ${EndIf}

    StrCpy $0 "$0\pptx-core"
    Push $0
    Call MCodeIsNonReparseDirectory
    Pop $5
    ${If} $5 != "1"
      Goto _mcode_pptx_cleanup_done
    ${EndIf}

    System::Alloc 592
    Pop $6
    ${If} $6 == 0
      Goto _mcode_pptx_cleanup_done
    ${EndIf}

    Push ""
    System::Call 'kernel32::FindFirstFileW(w "$0\*", p r6) p.r1'
    ${If} $1 != -1
      _mcode_pptx_scan_loop:
        System::Call '*$6(i .r2)'
        IntOp $3 $6 + 44
        System::Call '*$3(&w260 .r4)'
        IntOp $5 $2 & 0x10
        ${If} $5 != 0
          IntOp $5 $2 & 0x400
          ${If} $5 == 0
            Push $4
            Call MCodeIs64HexString
            Pop $5
            ${If} $5 == "1"
              Push $4
            ${EndIf}
          ${EndIf}
        ${EndIf}
        System::Call 'kernel32::FindNextFileW(p r1, p r6) i.r5'
        ${If} $5 != 0
          Goto _mcode_pptx_scan_loop
        ${EndIf}
      System::Call 'kernel32::FindClose(p r1) i.r5'
    ${EndIf}
    System::Free $6

    _mcode_pptx_delete_loop:
      Pop $4
      ${If} $4 != ""
        Push "$0\$4"
        Call MCodeRemoveLongPathTree
        Pop $5
        ${If} $5 == "1"
          !insertmacro customInstallerLog "event=legacy_pptx_core_removed dir=$4"
        ${Else}
          !insertmacro customInstallerLog "event=legacy_pptx_core_remove_failed dir=$4"
        ${EndIf}
        Goto _mcode_pptx_delete_loop
      ${EndIf}

    _mcode_pptx_cleanup_done:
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
!macroend
