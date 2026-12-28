; Only the originating client chooses the update ID. Nothing on the command
; line can supply a file path, installation scope or executable to relaunch.
Function BKQuickOuterArguments
  ${GetParameters} $R9
FunctionEnd

Function BKQuickParse
  StrCpy $BKQuickMode ""
  StrCpy $BKQuickRestart 0
  ${If} ${UAC_IsInnerInstance}
    ; The UAC child has extra internal arguments. Read the original command
    ; from the unelevated wrapper, just as we read the original HKCU.
    StrCpy $R9 "/BKInvalid"
    !insertmacro UAC_AsUser_Call Function BKQuickOuterArguments ${UAC_SYNCREGISTERS}
  ${Else}
    Call BKQuickOuterArguments
  ${EndIf}
  ${GetOptions} $R9 "/BK" $0
  ${If} ${Errors}
    ClearErrors
    Return
  ${EndIf}
  ${GetOptions} $R9 "/BKPid=" $BKQuickPid
  IntFmt $0 "%u" $BKQuickPid
  StrCmpS $0 $BKQuickPid 0 bkQuickInvalid
  StrCmp $0 0 bkQuickInvalid
  ${GetOptions} $R9 "/BKPrepare=" $BKQuickId
  ${IfNot} ${Errors}
    StrCpy $BKQuickMode prepare
    StrCmpS $R9 "/BKPrepare=$BKQuickId /BKPid=$BKQuickPid" bkQuickCheckId bkQuickInvalid
  ${EndIf}
  ${GetOptions} $R9 "/BKApply=" $BKQuickId
  StrCpy $BKQuickMode apply
  StrCmpS $R9 "/BKApply=$BKQuickId /BKPid=$BKQuickPid" bkQuickCheckId
  StrCmpS $R9 "/BKApply=$BKQuickId /BKPid=$BKQuickPid /BKRestart=1" 0 bkQuickInvalid
  StrCpy $BKQuickRestart 1
  bkQuickCheckId:
  StrLen $0 $BKQuickId
  StrCmp $0 32 0 bkQuickInvalid
  System::Call 'shlwapi::StrSpnW(w "$BKQuickId", w "0123456789abcdef")i.r0'
  StrCmp $0 32 0 bkQuickInvalid
  StrCpy $BKQuickPayload "$EXEDIR\bk-quick-$BKQuickId\payload"
  ClearErrors
  Return
  bkQuickInvalid:
  SetErrorLevel 10
  Quit
FunctionEnd

; Embed each archive once. The expected file hashes belong to the package,
; never to a cached directory that could have changed since preparation.
!macro BKPackageFiles ARCHIVE
  ${If} $BKQuickMode != ""
    !tempfile BK_MANIFEST
    !system 'powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "${PROJECT_DIR}\installer\quick-manifest.ps1" -Archive "${ARCHIVE}" -Output "${BK_MANIFEST}"' = 0
    File /oname=$PLUGINSDIR\bk-quick-manifest.txt "${BK_MANIFEST}"
    !delfile "${BK_MANIFEST}"
    !undef BK_MANIFEST
  ${EndIf}
  ${If} $BKQuickMode != apply
    !ifdef COMPRESS
      SetCompress off
    !endif
    File /oname=$PLUGINSDIR\bk-app.zip "${ARCHIVE}"
    !ifdef COMPRESS
      SetCompress "${COMPRESS}"
    !endif
  ${EndIf}
  Return
!macroend

; Match electron-builder's native ARM64 -> x64 -> ia32 package selection.
Function BKLoadPackage
  ClearErrors
  !ifdef APP_ARM64
    ${If} ${IsNativeARM64}
      !insertmacro BKPackageFiles "${APP_ARM64}"
    ${EndIf}
  !endif
  !ifdef APP_64
    ${If} ${RunningX64}
    ${OrIf} ${IsNativeARM64}
      !insertmacro BKPackageFiles "${APP_64}"
    ${EndIf}
  !endif
  !ifdef APP_32
    !insertmacro BKPackageFiles "${APP_32}"
  !else
    SetErrors
  !endif
FunctionEnd

; Keep a handle to the actual initiating process until the hand-off. A pipe
; acknowledgement by itself never authorizes replacing a running executable.
Function BKQuickInit
  SetErrorLevel 11
  ${If} $BKExisting != 1
  ${OrIf} $BKCompareResult != 1
  ${OrIf} $INSTDIR != $BKExistingPath
    Quit
  ${EndIf}
  ${If} $BKQuickMode == prepare
  ${AndIf} ${UAC_IsAdmin}
    Quit
  ${EndIf}
  System::Call 'kernel32::OpenProcess(i 0x101000, i 0, i $BKQuickPid)p.s'
  Pop $BKQuickHandle
  StrCmp $BKQuickHandle 0 0 +2
    Quit
  System::Call 'kernel32::QueryFullProcessImageNameW(p $BKQuickHandle, i 0, w .r1, *i ${NSIS_MAX_STRLEN})i.r0'
  ${If} $0 == 0
  ${OrIf} $1 != "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    Quit
  ${EndIf}
  SetErrorLevel 12
  Call BKLoadPackage
  IfErrors 0 +2
    Quit
  ; A short TEMP alias can contain "~1", which is deliberately rejected
  ; by the file helper. Expand the known, existing manifest first.
  System::Call 'kernel32::GetLongPathNameW(w "$PLUGINSDIR\bk-quick-manifest.txt", w .r2, i ${NSIS_MAX_STRLEN})i.r0'
  ${If} $0 == 0
  ${OrIf} $0 >= ${NSIS_MAX_STRLEN}
    Quit
  ${EndIf}
  System::Call 'kernel32::SetEnvironmentVariableW(w "BK_QUICK_PAYLOAD", w "$BKQuickPayload")i.r0'
  System::Call 'kernel32::SetEnvironmentVariableW(w "BK_QUICK_MANIFEST", w r2)i.r1'
  ${If} $0 == 0
  ${OrIf} $1 == 0
    Quit
  ${EndIf}
  ${If} $BKQuickMode == apply
    ; Only apply enters the assisted install section and possible UAC bridge.
    SetErrorLevel 2
    Return
  ${EndIf}
  !insertmacro BKRunFileHelper quickempty
  StrCmp $BKFilesExit 0 +2
    Quit
  nsisunz::Unzip "$PLUGINSDIR\bk-app.zip" "$BKQuickPayload"
  Pop $0
  StrCmp $0 success +2
    Quit
  !insertmacro BKRunFileHelper quickverify
  StrCmp $BKFilesExit 0 +2
    Quit
  SetErrorLevel 0
  Quit
FunctionEnd

; Only this PID may receive QUICK. BKConfirmed stays false, so enumerating
; Electron children and unrelated copies can never send a manual QUIT.
Function BKQuickWaitForExit
  StrCpy $BKQuitFailed 0
  StrCpy $BKSupportedCount 0
  StrCpy $BKRequestedPids "|"
  System::Call 'kernel32::GetTickCount()i.s'
  Pop $BKQuitStart
  Call BKFindRunning
  ${If} $BKOtherCount > 0
    Goto bkQuickStillRunning
  ${EndIf}
  StrCpy $BKProcessPid $BKQuickPid
  Call BKRequestQuit
  ${If} $BKQuitFailed != 0
  ${OrIf} $BKRequestedPids != "|$BKQuickPid|"
    StrCpy $BKInstallError "未收到客户端的保存确认。请检查设置和播放进度后重试，或手动安装。"
    Call BKAbortFileInstall
  ${EndIf}
  bkQuickWait:
  System::Call 'kernel32::WaitForSingleObject(p $BKQuickHandle, i 0)i.r0'
  ${If} $0 == 0
    Call BKFindRunning
    ${If} $BKTargetCount == 0
    ${AndIf} $BKOtherCount == 0
      System::Call 'kernel32::CloseHandle(p $BKQuickHandle)'
      Return
    ${EndIf}
  ${EndIf}
  System::Call 'kernel32::GetTickCount()i.r0'
  IntOp $0 $0 - $BKQuitStart
  ${If} $0 < 30000
    Sleep 100
    Goto bkQuickWait
  ${EndIf}
  bkQuickStillRunning:
  StrCpy $BKInstallError "仍有 BetterKuGou 进程在运行。请手动退出后重试，安装器不会强制结束进程。"
  Call BKAbortFileInstall
FunctionEnd

; Running this callback after the section completes keeps the install lock
; out of the new client's lifetime and never starts an elevated copy.
Function .onInstSuccess
  ${If} $BKQuickMode == apply
  ${AndIf} $BKDone == 1
    SetErrorLevel 0
    ${If} $BKQuickRestart == 1
    ${OrIf} ${FileExists} "$EXEDIR\bk-quick-$BKQuickId\reopen"
      ${StdUtils.ExecShellAsUser} $0 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "open" ""
      ${If} $0 == "error"
        MessageBox MB_OK|MB_ICONEXCLAMATION "更新已安装，请手动启动 BetterKuGou。"
      ${EndIf}
    ${EndIf}
  ${EndIf}
FunctionEnd
