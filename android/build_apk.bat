@echo off
setlocal
cd /d "%~dp0"
for /d %%D in ("C:\Program Files\Microsoft\jdk-17*") do set "JAVA_HOME=%%D"
set "ANDROID_HOME=%LOCALAPPDATA%\Android\Sdk"
set "GRADLE_BIN=%LOCALAPPDATA%\Gradle\gradle-8.9\bin\gradle.bat"
call "%GRADLE_BIN%" assembleDebug --no-daemon
if %errorlevel% neq 0 exit /b %errorlevel%
copy /y "app\build\outputs\apk\debug\app-debug.apk" "..\Presence.apk" >nul
echo Built ..\Presence.apk successfully.
pause
