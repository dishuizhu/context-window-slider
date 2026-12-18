@echo off
title ZCode context-window floating-slider patch
cd /d "%~dp0"
echo.
echo  === ZCode floating-slider patch ===
echo.
echo  IMPORTANT: close ZCode completely before continuing.
echo  (Tray icon too - check the system tray.)
echo.
pause
node apply-popover-patch.mjs --apply
echo.
echo  === finished ===
echo  Restart ZCode, then click the "context 512K" chip under the input box.
echo.
pause