@echo off
setlocal DisableDelayedExpansion
if not defined DSH_HOME set "DSH_HOME=%USERPROFILE%\.dsh"
set "NODE_EXE=%DSH_HOME%\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not exist "%NODE_EXE%" (
  echo DSH Node.js not found. Please start DSH first.
  pause
  exit /b 1
)
set "TARGET=%~dp0."
if not "%~1"=="" set "TARGET=%~f1"
"%NODE_EXE%" "%~dp0scripts\check-standalone.mjs" --workspace "%TARGET%"
set "CHECK_EXIT=%ERRORLEVEL%"
echo.
pause
exit /b %CHECK_EXIT%
