# Keep OpenTV.exe for the existing installer and signing contracts. Separate
# the candidate's default destination before the multi-user macros expand.
!include "brand.nsh"
!if "${APP_ID}" == "io.opentv.desktop.candidate"
  !define /redef APP_FILENAME "${BRAND_CANDIDATE_DIR}"
  !define DEEP_LINK_PROTOCOL_KEY "Software\Classes\opendesign-tv-candidate"
  !define UPDATE_PROTOCOL_KEY "Software\Classes\opentv-update-candidate"
!else
  !define DEEP_LINK_PROTOCOL_KEY "Software\Classes\opendesign-tv"
  !define UPDATE_PROTOCOL_KEY "Software\Classes\opentv-update"
!endif

# electron-builder generates NSIS file associations but no URL handler.
# Quote both arguments, including installations under a path containing spaces.
# electron-builder 26 uses the association name as ProgID. Verify this override
# before moving to v27, which generates hashed ProgIDs.
!macro quoteProjectHandler ext
  WriteRegStr SHELL_CONTEXT "Software\Classes\OpenDesignTV.${ext}\shell\open\command" "" '"$appExe" -- "%1"'
!macroend

# A different executable or even an extra argument means the command isn't ours.
!macro removeOwnedProtocol hive key directory
  Push $0
  ReadRegStr $0 ${hive} "${key}\shell\open\command" ""
  ${If} $0 == '"${directory}\${APP_EXECUTABLE_FILENAME}" -- "%1"'
    DeleteRegKey ${hive} "${key}"
  ${EndIf}
  Pop $0
  ClearErrors
!macroend

# On --updated, builder keeps or renames the existing .lnk without
# refreshing its comment. Preserve deleted links, custom comments, arguments,
# icons and the AppUserModelID. Only replace a shipped default on our target.
!include Win\COM.nsh
!macro refreshShortcut link
  ${If} ${FileExists} "${link}"
    System::Store S
    !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r0 ""
    ${If} $0 P<> 0
      ${IUnknown::QueryInterface} $0 '("${IID_IPersistFile}",.r1)'
      ${If} $1 P<> 0
        ${IPersistFile::Load} $1 '("${link}",0).r2'
        ${If} $2 = 0
          ${IShellLink::GetPath} $0 '(.r3,${NSIS_MAX_STRLEN},0,4).r2'
          ${If} $2 = 0
          ${AndIf} $3 == "$appExe"
            ${IShellLink::GetDescription} $0 '(.r3,${NSIS_MAX_STRLEN}).r2'
            ${If} $2 = 0
              ${If} $3 S== "OpenDesign TV cross-platform Electron desktop shell for macOS, Windows, and Linux."
              ${OrIf} $3 S== "OpenTV cross-platform Electron desktop shell for macOS, Windows, and Linux."
                ${IShellLink::SetDescription} $0 '("${APP_DESCRIPTION}").r2'
                ${If} $2 = 0
                  ${IPersistFile::Save} $1 '("${link}",1)'
                ${EndIf}
              ${EndIf}
            ${EndIf}
          ${EndIf}
        ${EndIf}
        ${IUnknown::Release} $1 ""
      ${EndIf}
      ${IUnknown::Release} $0 ""
    ${EndIf}
    System::Store L
    ClearErrors
  ${EndIf}
!macroend

!macro customInstall
  ${If} $keepShortcuts == "true"
    !insertmacro refreshShortcut "$newStartMenuLink"
    !insertmacro refreshShortcut "$newDesktopLink"
  ${EndIf}
  !if "${APP_ID}" == "io.opentv.desktop"
    !insertmacro quoteProjectHandler "odtv"
    !insertmacro quoteProjectHandler "opendesign-tv.zip"
    !insertmacro quoteProjectHandler "opentv.zip"
  !endif

  # The previous uninstaller keeps both commands on --updated. Only now,
  # after installApplicationFiles, can we remove owned HKCU shadows.
  ${If} $installMode == "all"
  ${AndIf} $previousUserInstall != ""
    !insertmacro removeOwnedProtocol HKCU "${DEEP_LINK_PROTOCOL_KEY}" "$previousUserInstall"
    !insertmacro removeOwnedProtocol HKCU "${UPDATE_PROTOCOL_KEY}" "$previousUserInstall"
  ${EndIf}

  WriteRegStr SHELL_CONTEXT "${DEEP_LINK_PROTOCOL_KEY}" "" "URL:${BRAND_DISPLAY_NAME}"
  WriteRegStr SHELL_CONTEXT "${DEEP_LINK_PROTOCOL_KEY}" "URL Protocol" ""
  WriteRegStr SHELL_CONTEXT "${DEEP_LINK_PROTOCOL_KEY}\shell\open\command" "" '"$appExe" -- "%1"'

  # Notification Center can launch the installed app after the banner expires.
  WriteRegStr SHELL_CONTEXT "${UPDATE_PROTOCOL_KEY}" "" "URL:${BRAND_DISPLAY_NAME} Update"
  WriteRegStr SHELL_CONTEXT "${UPDATE_PROTOCOL_KEY}" "URL Protocol" ""
  WriteRegStr SHELL_CONTEXT "${UPDATE_PROTOCOL_KEY}\shell\open\command" "" '"$appExe" -- "%1"'
  System::Call 'shell32::SHChangeNotify(i, i, i, i) v (0x08000000, 0, 0, 0)'
!macroend

# A drive letter and an NTFS folder mount can share a volume. Preserve the
# mount path for quota queries and use it as a fallback on network shares.
!macro resolveVolume directory root identity
  StrCpy ${root} ""
  StrCpy ${identity} ""
  System::Call 'kernel32::GetVolumePathNameW(w "${directory}", w .r6, i ${NSIS_MAX_STRLEN}) i.r8'
  ${If} $8 != 0
    StrCpy ${root} $6
    System::Call 'kernel32::GetVolumeNameForVolumeMountPointW(w "${root}", w .r6, i ${NSIS_MAX_STRLEN}) i.r8'
    ${If} $8 != 0
      StrCpy ${identity} $6
    ${Else}
      StrCpy ${identity} ${root}
    ${EndIf}
  ${EndIf}
!macroend

# Compare in KiB, preserving the 64-bit quota returned for this user. A
# redirected or inaccessible volume may not report space. In that case let
# the normal installer handle it rather than blocking on an unknown value.
!macro checkVolume root needed
  ${If} ${root} != ""
    System::Call 'kernel32::GetDiskFreeSpaceExW(w "${root}", *l .r7, p 0, p 0) i.r8'
    ${If} $8 != 0
      System::Int64Op $7 / 1024
      Pop $7
      System::Int64Op $7 < ${needed}
      Pop $8
      ${If} $8 != 0
        # Restart to Install passes /S --force-run and detaches. Show the
        # reason there too, but don't block an unattended /S installation.
        ${IfNot} ${Silent}
        ${OrIf} ${isForceRun}
          MessageBox MB_OK|MB_ICONSTOP|MB_SETFOREGROUND "${root}$\r$\n$(^SpaceRequired)${needed} KiB$\r$\n$(^SpaceAvailable)$7 KiB"
        ${EndIf}
        # Builder's outer process ignores the elevated child's exit code.
        ${If} ${UAC_IsInnerInstance}
          !insertmacro UAC_AsUser_Call Function diskFullExit 0
        ${EndIf}
        SetErrorLevel 112
        Quit
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro fileSizeKiB file size
  StrCpy ${size} 0
  ClearErrors
  FileOpen $7 "${file}" r
  ${IfNot} ${Errors}
    FileSeek $7 0 END ${size}
    FileClose $7
  ${EndIf}
  IntOp ${size} ${size} >>> 10
!macroend

# On Windows 10 1809+, compare total capacities. A quota can become
# binding only after uninstall frees files owned by another account.
!macro detectQuota root
  StrCpy $R3 0
  ${If} ${root} != ""
    StrCpy $9 -1
    System::Alloc 96
    Pop $R3
    ${If} $R3 != 0
      System::Call 'kernel32::GetDiskSpaceInformationW(w "${root}", p R3) i.r9'
      ${If} $9 == 0
        # DISK_SPACE_INFORMATION fields 1 and 4 are the actual and caller totals.
        System::Call '*$R3(l .r8,l,l,l .r7)'
      ${EndIf}
      System::Free $R3
    ${EndIf}
    StrCpy $R3 0
    ${If} $9 == 0
      StrCpy $9 1
    ${Else}
      # Older Windows and some remote volumes only expose current availability.
      System::Call 'kernel32::GetDiskFreeSpaceExW(w "${root}", *l .r7, p 0, *l .r8) i.r9'
    ${EndIf}
    ${If} $9 != 0
      System::Int64Op $7 < $8
      Pop $9
      ${If} $9 != 0
        StrCpy $R3 0x20000
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

# Credit only allocated bytes in regular files, both in the old tree and cache.
!macro allocatedFileKiB file size
  StrCpy ${size} 0
  StrCpy $9 "${file}"
  System::Call 'kernel32::GetFileAttributesW(w r9) i.r7'
  IntOp $7 $7 & 0x410
  ${If} $7 == 0
    # Query FILE_STANDARD_INFO with a metadata-only, shared handle.
    # NumberOfLinks follows two LARGE_INTEGER fields. Don't count files
    # whose other names could survive the upgrade, or ambiguous results.
    System::Call 'kernel32::CreateFileW(w r9, i R3, i 7, p 0, i 3, i 0x00200000, p 0) p.r7'
    ${If} $7 != -1
      System::Alloc 24
      Pop $8
      ${If} $8 != 0
        System::Call 'kernel32::GetFileInformationByHandleEx(p r7, i 1, p r8, i 24) i.R8'
        ${If} $R8 != 0
          System::Call '*$8(l,l,i .R8)'
          ${If} $R8 == 1
          ${AndIf} $R3 != 0
            Call checkQuotaOwner
          ${EndIf}
          ${If} $R8 == 1
            System::Call 'kernel32::GetCompressedFileSizeW(w r9, p 0) i.R8'
            ${If} $R8 != -1
              IntOp ${size} $R8 >>> 10
            ${EndIf}
          ${EndIf}
        ${EndIf}
        System::Free $8
      ${EndIf}
      System::Call 'kernel32::CloseHandle(p r7)'
    ${EndIf}
  ${EndIf}
!macroend

# The assisted installer appends APP_FILENAME to a selected directory.
# An earlier silent /D install can have any name. Keep its recorded path
# when the user accepts it, and use the normal guard for new destinations.
!macro customPageAfterChangeDir
  !define /redef MUI_PAGE_CUSTOMFUNCTION_PRE preserveInstallLocation
  Function preserveInstallLocation
    ReadRegStr $0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $0 == ""
    ${OrIf} $0 != $INSTDIR
      Call instFilesPre
    ${EndIf}
    Call checkInstallSpace
  FunctionEnd

  Function diskFullExit
    SetErrorLevel 112
  FunctionEnd

  # $7 is the open file. Return 1 in $R8 only for a matching owner SID.
  Function checkQuotaOwner
    Push $0
    Push $1
    Push $2
    Push $3
    Push $4
    StrCpy $R8 0
    # TOKEN_USER including SECURITY_MAX_SID_SIZE fits in 128 bytes.
    # -4 is the Windows 10+ current-process token pseudo-handle.
    System::Alloc 128
    Pop $0
    ${If} $0 != 0
      System::Call 'advapi32::GetTokenInformation(p -4, i 1, p r0, i 128, *i .r4) i.r1'
      ${If} $1 != 0
        System::Call '*$0(p .r1)'
        System::Call 'advapi32::GetSecurityInfo(p r7, i 1, i 1, *p .r2, p 0, p 0, p 0, *p .r3) i.r4'
        ${If} $4 == 0
          ${If} $2 != 0
            System::Call 'advapi32::EqualSid(p r1, p r2) i.R8'
          ${EndIf}
          System::Call 'kernel32::LocalFree(p r3)'
        ${EndIf}
      ${EndIf}
      System::Free $0
    ${EndIf}
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd

  # A repair can retain its registry entry after losing most of the files.
  # Count only the bytes still present, stopping at the credit limit ($6).
  # Skip reparse points, unreadable files and truncated paths.
  Function measureInstalledFiles
    Push $R6
    Push $R7
    FindFirst $R6 $R7 "$R5\*"
    ${DoWhile} $R7 != ""
      ${If} $R7 != "."
      ${AndIf} $R7 != ".."
        StrCpy $9 "$R5\$R7"
        StrLen $7 $9
        IntOp $7 $7 + 3
        ${If} $7 < ${NSIS_MAX_STRLEN}
          System::Call 'kernel32::GetFileAttributesW(w r9) i.r7'
          IntOp $8 $7 & 0x400
          ${If} $8 == 0
            ${If} $7 & 0x10
              Push $R5
              StrCpy $R5 $9
              Call measureInstalledFiles
              Pop $R5
            ${Else}
              !insertmacro allocatedFileKiB "$9" $R9
              IntOp $R4 $R4 + $R9
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${EndIf}
      ${If} $R4 >= $6
        ${ExitDo}
      ${EndIf}
      FindNext $R6 $R7
    ${Loop}
    FindClose $R6
    Pop $R7
    Pop $R6
  FunctionEnd

  Function checkInstallSpace
    System::Store S
    # Resolve mount points even for a destination that doesn't exist yet.
    !insertmacro resolveVolume "$INSTDIR" $0 $R0
    !insertmacro resolveVolume "$TEMP" $1 $R1
    SetShellVarContext current
    # The updater's own directory may be an NTFS mount below LocalAppData.
    !insertmacro resolveVolume "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}" $2 $R2
    !insertmacro detectQuota $2
    !insertmacro allocatedFileKiB "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}" $6
    ${If} $installMode == "all"
      SetShellVarContext all
    ${EndIf}

    # TEMP always needs the entire archive and extracted tree, even after
    # a differential download. Only discount the two destinations below.
    !insertmacro fileSizeKiB "$EXEPATH" $3
    IntOp $3 $3 + 1024
    IntOp $4 ${APP_64_UNPACKED_SIZE} + 16384
    IntOp $5 $4 + $3
    IntOp $3 $3 - $6
    ${If} $3 < 1024
      StrCpy $3 1024
    ${EndIf}

    # Builder 26 records the old unpacked KiB count. Use it only when
    # uninstallOldVersion will replace this exact installation in scope.
    ReadRegStr $6 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $6 == $INSTDIR
    ${AndIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      ReadRegStr $6 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString
      ${If} $6 != ""
        ReadRegDWORD $6 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" EstimatedSize
        ${If} $6 > 0
          ${If} $6 > ${APP_64_UNPACKED_SIZE}
            StrCpy $6 ${APP_64_UNPACKED_SIZE}
          ${EndIf}
          StrCpy $R4 0
          StrCpy $R5 $INSTDIR
          !insertmacro detectQuota $0
          Call measureInstalledFiles
          ${If} $R4 < $6
            StrCpy $6 $R4
          ${EndIf}
          IntOp $4 $4 - $6
        ${EndIf}
      ${EndIf}
    ${EndIf}
    ${If} $R2 == $R0
      IntOp $4 $4 + $3
    ${ElseIf} $R2 == $R1
      IntOp $5 $5 + $3
    ${Else}
      !insertmacro checkVolume $2 $3
    ${EndIf}
    ${If} $R1 == $R0
      IntOp $4 $4 + $5
    ${Else}
      !insertmacro checkVolume $1 $5
    ${EndIf}
    !insertmacro checkVolume $0 $4
    System::Store L
    ClearErrors
  FunctionEnd
!macroend

# The pinned builder's stock makensis has no LogSet support. Emit bounded
# stage records only in the E2E process's private TEMP. Never log arguments.
!include LogicLib.nsh
!macro openTvStage stage
  Push $0
  Push $1
  ReadEnvStr $0 "OPENTV_NSIS_DIAGNOSTICS"
  ${If} $0 == "1"
    GetTempFileName $0 "$TEMP"
    FileOpen $1 "$0" w
    FileWrite $1 "${stage}"
    FileClose $1
    Rename "$0" "$0.opentv-stage"
  ${EndIf}
  Pop $1
  Pop $0
  ClearErrors
!macroend

!macro customInit
  # Capture the per-user owner before an all-users install uninstalls it.
  Var /GLOBAL previousUserInstall
  ReadRegStr $previousUserInstall HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ClearErrors
  !insertmacro openTvStage "install-init"
  # Silent upgrades skip all page callbacks. If both scopes exist, the
  # installer section selects the machine scope even when HKCU is present.
  ${If} ${Silent}
    # The outer instance may have different quotas and TEMP paths. Builder
    # relaunches .onInit as the installing admin before touching old files.
    ${If} $hasPerMachineInstallation != "1"
      Call checkInstallSpace
    ${ElseIf} ${UAC_IsAdmin}
      !insertmacro setInstallModePerAllUsers
      Call checkInstallSpace
    ${EndIf}
  ${EndIf}
!macroend
!macro customUnInit
  !insertmacro openTvStage "uninstall-init"
!macroend
!ifdef BUILD_UNINSTALLER
  Function un.onUninstSuccess
    !insertmacro openTvStage "uninstalled"
  FunctionEnd
!else
  Function .onInstSuccess
    !insertmacro openTvStage "installed"
  FunctionEnd
!endif

# DeleteFileW rejects read-only files. Use the same handle to clear and,
# on failure, restore the bit. Never change a link target or another hard link.
!macro tryDeleteAppExecutable file
  Push $3
  Push $4
  Push $5
  Push $6
  StrCpy $3 -1
  StrCpy $6 0
  System::Call 'kernel32::GetFileAttributesW(w "${file}") i.r4'
  ${If} $4 != -1
  ${AndIf} $4 & 1
    # READ_ATTRIBUTES | WRITE_ATTRIBUTES, share all, OPEN_REPARSE_POINT.
    System::Call 'kernel32::CreateFileW(w "${file}", i 0x180, i 7, p 0, i 3, i 0x00200000, p 0) p.r3'
    ${If} $3 != -1
      System::Alloc 52
      Pop $4
      ${If} $4 != 0
        System::Call 'kernel32::GetFileInformationByHandle(p r3, p r4) i.r5'
        ${If} $5 != 0
          # BY_HANDLE_FILE_INFORMATION: attributes at 0, link count at 40.
          System::Call '*$4(i .r5, i,i,i,i,i,i,i,i,i, i .r6)'
          IntOp $1 $5 & 0x411
          ${If} $1 == 1
          ${AndIf} $6 == 1
            IntOp $1 $5 & 0xFFFFFFFE
            ${IfThen} $1 == 0 ${|} StrCpy $1 0x80 ${|} # FILE_ATTRIBUTE_NORMAL
            # FILE_BASIC_INFO with zero timestamps leaves them unchanged.
            System::Call '*$4(l 0, l 0, l 0, l 0, i r1)'
            System::Call 'kernel32::SetFileInformationByHandle(p r3, i 0, p r4, i 40) i.r6'
          ${Else}
            StrCpy $6 0
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}

  # Even if attribute access failed, use the actual delete result for retries.
  System::Call 'kernel32::DeleteFileW(w "${file}") i.r1 ?e'
  Pop $2
  ${If} $3 != -1
    ${If} $6 != 0
    ${AndIf} $1 == 0
      System::Call '*$4(l 0, l 0, l 0, l 0, i r5)'
      System::Call 'kernel32::SetFileInformationByHandle(p r3, i 0, p r4, i 40) i.r6'
      ${IfThen} $6 == 0 ${|} DetailPrint "Could not restore executable attributes." ${|}
    ${EndIf}
    ${If} $4 != 0
      System::Free $4
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r3)'
  ${EndIf}
  Pop $6
  Pop $5
  Pop $4
  Pop $3
!macroend

# Claim the installed name before touching user settings. MoveFileEx without
# flags cannot overwrite a destination or fall back to a cross-volume copy.
!macro tryStageAppExecutable file
  System::Call 'kernel32::GetFileAttributesW(w "${file}") i.r1'
  IntOp $2 $1 & 0x410
  ${If} $1 != -1
  ${AndIf} $2 != 0
    Abort "Unexpected executable type."
  ${EndIf}
  System::Call 'kernel32::MoveFileExW(w "${file}", w R9, i 0) i.r1 ?e'
  Pop $2
  ${If} $1 == 0
    StrCpy $R8 0
  ${Else}
    StrCpy $R8 1
  ${EndIf}
!macroend

# Builder's plain uninstall runs RMDir /r once and ignores errors. Bound
# retries for both the initial rename and deletion of the cleanup runtime.
!macro removeAppExecutable operation file
  Push $0
  Push $1
  Push $2
  StrCpy $0 40
  ${Do}
    !insertmacro ${operation} "${file}"
    ${If} $1 != 0
    ${OrIf} $2 == 2  # file already absent
    ${OrIf} $2 == 3  # path already absent
      ${ExitDo}
    ${EndIf}
    # Mapped images can report access denied instead of a sharing violation.
    ${If} $2 == 5
    ${OrIf} $2 == 32
    ${OrIf} $2 == 33
      ${If} $0 > 0
        ${If} $0 == 40
          !insertmacro openTvStage "executable-busy"
        ${EndIf}
        Sleep 250
        IntOp $0 $0 - 1
        ${Continue}
      ${EndIf}
    ${EndIf}
    !insertmacro openTvStage "executable-delete-failed"
    Abort "Cannot remove ${APP_EXECUTABLE_FILENAME} (Windows error $2). Close the app and retry uninstall."
  ${Loop}
  Pop $2
  Pop $1
  Pop $0
  ClearErrors
!macroend

# electron-builder invokes the old uninstaller during upgrades too.
!macro customUnInstall
  # This hook runs before un.atomicRMDir. On a locked file, un.restoreFiles
  # rolls back only the files and aborts. Leave protocol changes to customInstall.
  ${IfNot} ${isUpdated}
    # Only stable owns host setup. Keep Electron beside its DLLs but take
    # the installed name out of service before irreversible agent cleanup.
    !if "${APP_ID}" == "io.opentv.desktop"
      Push $R8
      Push $R9
      System::Call 'ole32::CoCreateGuid(g .R9) i.R8'
      ${IfThen} $R8 != 0 ${|} Abort "Could not allocate cleanup name." ${|}
      StrCpy $R9 "$INSTDIR\$R9.exe"
      !insertmacro removeAppExecutable tryStageAppExecutable "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      # Missing executable on a repair uninstall. Never run an unclaimed file.
      StrCmp $R8 0 cleanupDone
      Push $0
      System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", t "1")'
      nsExec::Exec /TIMEOUT=30000 '"$R9" "$INSTDIR\resources\app-server\server\mcp\cleanup-cli.mjs"'
      Pop $0
      System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", p 0)'
      ${IfThen} $0 != "0" ${|} DetailPrint "Some local agent settings could not be restored." ${|}
      Pop $0
      !insertmacro removeAppExecutable tryDeleteAppExecutable "$R9"
      cleanupDone:
      Pop $R9
      Pop $R8
    !else
      !insertmacro removeAppExecutable tryDeleteAppExecutable "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    !endif
    !insertmacro removeOwnedProtocol SHELL_CONTEXT "${DEEP_LINK_PROTOCOL_KEY}" "$INSTDIR"
    !insertmacro removeOwnedProtocol SHELL_CONTEXT "${UPDATE_PROTOCOL_KEY}" "$INSTDIR"
  ${EndIf}
!macroend
