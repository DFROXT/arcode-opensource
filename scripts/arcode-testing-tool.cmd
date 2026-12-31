@echo off
rem Arcode testing addon — double-click launcher.
rem Runs the self-check tool: static gates always, plus the live isolated
rem Electron run when the first argument is --live.
setlocal
node "%~dp0arcode-testing-tool.mjs" %*
echo.
if "%1"=="" echo Tip: run "arcode-testing-tool.cmd --live" to also drive the app in an isolated profile.
pause
