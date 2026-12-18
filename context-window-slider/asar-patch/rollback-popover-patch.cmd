@echo off
title ZCode context-window floating-slider rollback
cd /d "%~dp0"
echo.
echo  === rolling back ZCode patch ===
echo  (restores app.asar from the .popover-bak backup)
echo.
node apply-popover-patch.mjs --rollback
echo.
pause