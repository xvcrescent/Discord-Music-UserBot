@echo off
setlocal EnableExtensions
cd /d "%~dp0"

where powershell >nul 2>&1
if errorlevel 1 (
  echo PowerShell is required to start the bot.
  echo It is included with Windows. If this message appears, install PowerShell and try again.
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-bot.ps1" %*
set "CODE=%ERRORLEVEL%"
if not "%CODE%"=="0" (
  echo.
  echo The bot stopped. Details are in bot.log.
  echo If the token was rejected, put a fresh token in data\.discord-token and run this again.
  pause
)
exit /b %CODE%
