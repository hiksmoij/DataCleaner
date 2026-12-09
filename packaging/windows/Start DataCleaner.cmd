@echo off
setlocal
pushd "%~dp0" || exit /b 1
if not exist "runtime\python.exe" (
    echo Extract the entire DataCleaner ZIP before starting the app.
    pause
    popd
    exit /b 1
)

"runtime\python.exe" -B "launch.py"
set "DATACLEANER_EXIT=%ERRORLEVEL%"
if not "%DATACLEANER_EXIT%"=="0" (
    echo.
    echo DataCleaner stopped with an error. Ask the person who provided the ZIP for help.
    pause
)
popd
exit /b %DATACLEANER_EXIT%
