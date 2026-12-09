@echo off
setlocal EnableExtensions
cd /d "%~dp0"
call "%~dp0setup.bat" %*
exit /b %ERRORLEVEL%
