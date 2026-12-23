@echo off
setlocal DisableDelayedExpansion
if not defined DSH_HOME set "DSH_HOME=%USERPROFILE%\.dsh"
set "NODE_EXE=%DSH_HOME%\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not exist "%NODE_EXE%" (
  echo DSH Node.js not found. Start DSH first or see README.md for Node.js 24 commands.
  pause
  exit /b 1
)
"%NODE_EXE%" "%~dp0scripts\link-skills.mjs" --install --all
set "RESULT=%ERRORLEVEL%"
if "%RESULT%"=="0" (echo OK.) else (echo Failed. See the message above.)
pause
exit /b %RESULT%
