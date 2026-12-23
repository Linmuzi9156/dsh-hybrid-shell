@echo off
setlocal
if not defined DSH_HOME set "DSH_HOME=%USERPROFILE%\.dsh"
set "NODE_EXE=%DSH_HOME%\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node.exe"
"%NODE_EXE%" "%~dp0scripts\doctor.mjs"
set "REPORT_EXIT=%ERRORLEVEL%"
echo.
pause
exit /b %REPORT_EXIT%
