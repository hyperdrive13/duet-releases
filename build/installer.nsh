; Duet Matrix installer hooks (electron-builder includes this file; see build/electron-builder.json nsis.include).

; Installing, updating or uninstalling while Duet Matrix runs: first leave the "uninstalling" marker its crash
; watchdog checks (src/watchdog.js), so the watchdog never starts it again, then close it and its whole process tree.
; Only "Duet Matrix.exe" is closed: the original Duet ("Duet.exe") is never touched.
!macro customCheckAppRunning
  CreateDirectory "$INSTDIR"
  FileOpen $0 "$INSTDIR\uninstalling" w
  FileWrite $0 "installer"
  FileClose $0
  nsExec::Exec '"$SYSDIR\taskkill.exe" /F /T /IM "${PRODUCT_FILENAME}.exe"'
  Pop $0
  Sleep 2000
  nsExec::Exec '"$SYSDIR\taskkill.exe" /F /T /IM "${PRODUCT_FILENAME}.exe"'
  Pop $0
  Sleep 500
!macroend

; After installing or updating: the app may run (and be restarted after a crash) again.
!macro customInstall
  Delete "$INSTDIR\uninstalling"
!macroend
