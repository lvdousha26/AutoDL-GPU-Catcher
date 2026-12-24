@echo off
setlocal
where node.exe >nul 2>&1
if errorlevel 1 (
  echo Node.js is required. Open INSTALL.html for the offline installer.
  pause
  exit /b 1
)
start "AutoDL Update" /min node.exe "%~dp0scripts\serve-install.cjs" --open
