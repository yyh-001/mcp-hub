@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Starting DeskPort Control Panel on http://127.0.0.1:3300 ...
start "" http://127.0.0.1:3300
node hub.js --autostart simple
pause
