@echo off
rem Restart the DSH web GUI with LAN access and print the access URLs.
rem Double-click this after a reboot, a Wi-Fi change, or a DSH upgrade.
rem The current browser page disconnects and reconnects after the restart.
setlocal
title DSH web - restart with LAN access
pushd "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-dsh-web.ps1" -Restart
set RC=%errorlevel%
echo.
if not "%RC%"=="0" echo [launcher exit %RC% - see %~dp0start-dsh-web.log]
echo URL(s), first line is for the phone (also copied to clipboard):
type "%~dp0lan-url.txt" 2>nul
echo.
echo Phone still cannot connect? Run allow-dsh-firewall.ps1 as administrator.
popd
echo.
pause
