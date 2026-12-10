; fnloom's additions to the Windows installer (electron-builder includes build/installer.nsh):
;
; - the "Keep fnloom running in the background" page (on by default), whose answer the app reads on its first start
;   from %APPDATA%\fnloom\installer.json (src/main/main.ts, startBackground);
; - the background service (src/main/background.ts) is asked to stop in the install step, before the app's files are
;   replaced (it runs the app's own Node.js), and is started again after;
; - a reinstall shows the page set to what the computer has now (on when the task exists or the app never ran);
; - the "Let phones and other devices on my network connect" page (off by default): the installer is per-user and
;   has no administrator rights, so it only records the choice (installer.json, "firewall"); the app adds the Windows
;   Firewall rule once its hub runs, for the port it actually got, asking Windows for permission then
;   (src/main/firewall.ts, keepFirewallRule);
; - uninstalling stops and removes the service, and removes the firewall rule if there is one (Windows asks for
;   permission only then).
;
; The service's folder and task name are the app's defaults: %APPDATA%\fnloom\service and "fnloom-hub".

!include nsDialogs.nsh
!include LogicLib.nsh

; with customCheckAppRunning defined, electron-builder leaves out what its own check needs: brought in here
!include "getProcessInfo.nsh"
Var pid

!define FNLOOM_TASK "fnloom-hub"
!define FNLOOM_SERVICE "$APPDATA\fnloom\service"
; Removes the "fnloom hub" firewall rule when there is one: a PowerShell (no administrator rights) looks for it and only
; then starts an elevated one to remove it. Exactly src/main/firewall.ts removeFirewallCommandLine() (a test checks).
!define FNLOOM_REMOVE_FIREWALL `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "if (Get-NetFirewallRule -DisplayName 'fnloom hub' -ErrorAction SilentlyContinue) { Start-Process -FilePath powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile -NonInteractive -EncodedCommand UgBlAG0AbwB2AGUALQBOAGUAdABGAGkAcgBlAHcAYQBsAGwAUgB1AGwAZQAgAC0ARABpAHMAcABsAGEAeQBOAGEAbQBlACAAJwBmAG4AbABvAG8AbQAgAGgAdQBiACcAIAAtAEUAcgByAG8AcgBBAGMAdABpAG8AbgAgAFMAaQBsAGUAbgB0AGwAeQBDAG8AbgB0AGkAbgB1AGUA' }"`

; ask the background service to stop (it watches for the stop file) and wait up to 30 seconds for it to go
!macro fnloomStopBackground WAS_RUNNING
  StrCpy ${WAS_RUNNING} "0"
  ${If} ${FileExists} "${FNLOOM_SERVICE}\runner.pid"
    StrCpy ${WAS_RUNNING} "1"
    FileOpen $R8 "${FNLOOM_SERVICE}\stop" w
    FileWrite $R8 "installer"
    FileClose $R8
    StrCpy $R9 0
    ${Do}
      ${IfNot} ${FileExists} "${FNLOOM_SERVICE}\runner.pid"
        ${ExitDo}
      ${EndIf}
      ${If} $R9 >= 120
        ${ExitDo}
      ${EndIf}
      Sleep 250
      IntOp $R9 $R9 + 1
    ${Loop}
  ${EndIf}
!macroend

!ifndef BUILD_UNINSTALLER
  Var fnloomBackground
  Var fnloomBackgroundBox
  Var fnloomHubWasRunning
  Var fnloomFirewall
  Var fnloomFirewallBox
  Var fnloomChoices

  ; A one-click installer has no pages but a license page, and fnloom has no license file to show: the page goes
  ; there. The one-click template marks that page to be skipped on an update (skipPageIfUpdated); that mark is taken
  ; here so it doesn't fall on the install page after it, and this page skips itself on an update instead.
  !macro licensePage
    !ifdef MUI_PAGE_CUSTOMFUNCTION_PRE
      !define FNLOOM_SKIP_IF_UPDATED "${MUI_PAGE_CUSTOMFUNCTION_PRE}"
      !undef MUI_PAGE_CUSTOMFUNCTION_PRE
    !endif
    Page custom fnloomBackgroundPage fnloomBackgroundPageLeave
    Page custom fnloomNetworkPage fnloomNetworkPageLeave

    Function fnloomBackgroundPage
      !ifdef FNLOOM_SKIP_IF_UPDATED
        ; the template's skip function stays referenced (an unused function is a build warning)
        GetFunctionAddress $0 ${FNLOOM_SKIP_IF_UPDATED}
      !endif
      ${If} ${isUpdated}
        Abort
      ${EndIf}
      ${If} ${Silent}
        Abort
      ${EndIf}
      ; on by default; a reinstall shows what this computer has now
      ${If} $fnloomBackground == ""
        StrCpy $fnloomBackground "1"
        ${If} ${FileExists} "$APPDATA\fnloom\settings.json"
          nsExec::Exec '"$SYSDIR\schtasks.exe" /Query /TN "${FNLOOM_TASK}"'
          Pop $0
          ${If} $0 != 0
            StrCpy $fnloomBackground "0"
          ${EndIf}
        ${EndIf}
      ${EndIf}
      !insertmacro MUI_HEADER_TEXT "Keep fnloom running" "Your hub can keep running when the fnloom window is closed."
      nsDialogs::Create 1018
      Pop $0
      ${If} $0 == error
        Abort
      ${EndIf}
      ${NSD_CreateLabel} 0 0 100% 52u "With this on, your fnloom hub keeps running in the background after you quit the app, and starts when you sign in to this computer, so your phone can use it whenever this computer is on.$\r$\n$\r$\nYou can change this later in the app or its tray menu."
      Pop $0
      ${NSD_CreateCheckbox} 0 60u 100% 12u "Keep fnloom running in the background"
      Pop $fnloomBackgroundBox
      ${If} $fnloomBackground == "1"
      ${OrIf} $fnloomBackground == "1!"
        ${NSD_Check} $fnloomBackgroundBox
      ${EndIf}
      nsDialogs::Show
    FunctionEnd

    Function fnloomBackgroundPageLeave
      ${NSD_GetState} $fnloomBackgroundBox $0
      ${If} $0 == ${BST_CHECKED}
        StrCpy $fnloomBackground "1"
      ${Else}
        StrCpy $fnloomBackground "0"
      ${EndIf}
      ; the page was answered (the install section writes the answer)
      StrCpy $fnloomBackground "$fnloomBackground!"
    FunctionEnd

    ; Off by default: adding a firewall rule needs administrator rights, which this per-user installer doesn't have;
    ; ticked, the app asks Windows for them when its hub first runs.
    Function fnloomNetworkPage
      ${If} ${isUpdated}
        Abort
      ${EndIf}
      ${If} ${Silent}
        Abort
      ${EndIf}
      !insertmacro MUI_HEADER_TEXT "Phones and other devices" "Use fnloom from your phone on the same Wi-Fi."
      nsDialogs::Create 1018
      Pop $0
      ${If} $0 == error
        Abort
      ${EndIf}
      ${NSD_CreateLabel} 0 0 100% 62u "Windows Firewall may stop your phone and other computers on your network from reaching your fnloom hub. With this on, fnloom adds a Windows Firewall rule for its hub (home and work networks only, not public Wi-Fi). Windows asks for permission when fnloom first starts.$\r$\n$\r$\nYou can also do this later from the fnloom start page."
      Pop $0
      ; two lines' room: the label wraps rather than being cut off
      ${NSD_CreateCheckbox} 0 68u 100% 20u "Let phones and other devices on my network connect (adds a Windows Firewall rule)"
      Pop $fnloomFirewallBox
      ${NSD_AddStyle} $fnloomFirewallBox ${BS_MULTILINE}
      ${If} $fnloomFirewall == "1!"
        ${NSD_Check} $fnloomFirewallBox
      ${EndIf}
      nsDialogs::Show
    FunctionEnd

    Function fnloomNetworkPageLeave
      ${NSD_GetState} $fnloomFirewallBox $0
      ${If} $0 == ${BST_CHECKED}
        StrCpy $fnloomFirewall "1!"
      ${Else}
        StrCpy $fnloomFirewall "0!"
      ${EndIf}
    FunctionEnd
  !macroend

  ; electron-builder checks the app isn't running in the install step, before any file is replaced (after the pages,
  ; so a cancelled installer leaves the hub running): the background hub is stopped there too
  !macro customCheckAppRunning
    !insertmacro fnloomStopBackground $fnloomHubWasRunning
    !insertmacro IS_POWERSHELL_AVAILABLE
    !insertmacro _CHECK_APP_RUNNING
  !macroend

  !macro customInstall
    ; the pages' answers, for the app's first start (src/main/installer-choices.ts)
    StrCpy $fnloomChoices ""
    ${If} $fnloomBackground == "1!"
      StrCpy $fnloomChoices '"background":true'
    ${ElseIf} $fnloomBackground == "0!"
      StrCpy $fnloomChoices '"background":false'
    ${EndIf}
    ${If} $fnloomFirewall == "1!"
    ${OrIf} $fnloomFirewall == "0!"
      ${If} $fnloomChoices != ""
        StrCpy $fnloomChoices "$fnloomChoices,"
      ${EndIf}
      ${If} $fnloomFirewall == "1!"
        StrCpy $fnloomChoices '$fnloomChoices"firewall":true'
      ${Else}
        StrCpy $fnloomChoices '$fnloomChoices"firewall":false'
      ${EndIf}
    ${EndIf}
    ${If} $fnloomChoices != ""
      CreateDirectory "$APPDATA\fnloom"
      FileOpen $0 "$APPDATA\fnloom\installer.json" w
      FileWrite $0 "{$fnloomChoices}"
      FileClose $0
    ${EndIf}
    ; it was running before the files were replaced: it runs the new ones now
    ${If} $fnloomHubWasRunning == "1"
      nsExec::Exec '"$SYSDIR\schtasks.exe" /Run /TN "${FNLOOM_TASK}"'
      Pop $0
    ${EndIf}
  !macroend
!else
  !macro customCheckAppRunning
    !insertmacro IS_POWERSHELL_AVAILABLE
    !insertmacro _CHECK_APP_RUNNING
  !macroend

  !macro customUnInstall
    ${IfNot} ${isUpdated}
      !insertmacro fnloomStopBackground $R7
      nsExec::Exec '"$SYSDIR\schtasks.exe" /Delete /TN "${FNLOOM_TASK}" /F'
      Pop $0
      ; still registered (it couldn't be deleted): its files stay, so it doesn't run a program that is gone
      nsExec::Exec '"$SYSDIR\schtasks.exe" /Query /TN "${FNLOOM_TASK}"'
      Pop $0
      ${If} $0 != 0
      Delete "${FNLOOM_SERVICE}\runner.js"
      Delete "${FNLOOM_SERVICE}\config.json"
      Delete "${FNLOOM_SERVICE}\run-hidden.vbs"
      Delete "${FNLOOM_SERVICE}\task.xml"
      Delete "${FNLOOM_SERVICE}\stop"
      Delete "${FNLOOM_SERVICE}\runner.pid"
      RMDir "${FNLOOM_SERVICE}"
      ${EndIf}
      ; the hub's firewall rule (best effort; Windows asks for permission only when there is one)
      nsExec::Exec `${FNLOOM_REMOVE_FIREWALL}`
      Pop $0
    ${EndIf}
  !macroend
!endif
