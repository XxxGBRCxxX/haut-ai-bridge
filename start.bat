@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "PORT=8790"
set "HOST=127.0.0.1"

echo ============================================
echo   工大 AI 桥 - 一键启动
echo ============================================

set "NODE_EXE="
for %%I in (node.exe) do if not "%%~$PATH:I"=="" set "NODE_EXE=%%~$PATH:I"
if not defined NODE_EXE (
  for %%P in (
    "%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
    "%ProgramFiles%\nodejs\node.exe"
    "%LOCALAPPDATA%\Programs\nodejs\node.exe"
  ) do if not defined NODE_EXE if exist "%%~P" set "NODE_EXE=%%~P"
)
if not defined NODE_EXE (
  echo [错误] 没找到 Node.js。装一个 Node 18+ 再跑：https://nodejs.org/
  pause
  exit /b 1
)
echo [1/3] Node: %NODE_EXE%
for /f "tokens=*" %%v in ('"%NODE_EXE%" -v') do echo        版本 %%v

rem ---- 先看端口有没有人占着（占着的多半就是上一次没关掉的桥）
set "BUSY_PID="
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /r /c:"TCP.*:%PORT% .*LISTENING"') do if not defined BUSY_PID set "BUSY_PID=%%p"

if defined BUSY_PID (
  if /i "%~1"=="kill" (
    echo [2/3] 按 kill 要求，杀掉占用 %PORT% 的进程 !BUSY_PID!
    taskkill /PID !BUSY_PID! /F >nul 2>&1
    exit /b 0
  )
  if /i "%~1"=="restart" (
    echo [2/3] 端口 %PORT% 上有进程 !BUSY_PID!，按 restart 要求先关掉它
    taskkill /PID !BUSY_PID! /F >nul 2>&1
    timeout /t 1 /nobreak >nul
    set "BUSY_PID="
  ) else (
    echo [2/3] 端口 %PORT% 已经被进程 !BUSY_PID! 占着，不再重复启动
    powershell -NoProfile -Command "try{(Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 'http://%HOST%:%PORT%/health').StatusCode}catch{0}" > "%TEMP%\haut_bridge_health.txt"
    set /p HEALTH=<"%TEMP%\haut_bridge_health.txt"
    del "%TEMP%\haut_bridge_health.txt" >nul 2>&1
    if "!HEALTH!"=="200" (
      echo        探到 /health = 200，说明桥已经在跑，直接打开控制台
      if not "%HAUT_NO_BROWSER%"=="1" start "" http://%HOST%:%PORT%/
      echo.
      echo 要换新版本再跑，双击 start.bat 时带上 restart（会先杀旧进程）：
      echo     start.bat restart
      echo 只想杀掉它、不启动：
      echo     start.bat kill
      pause
      exit /b 0
    )
    rem /health 探不通：占着端口的是 node 时，多半是上一次没关掉的桥，直接杀掉再起
    set "IMG="
    for /f "tokens=1 delims=," %%n in ('tasklist /FI "PID eq !BUSY_PID!" /FO CSV /NH 2^>nul') do set "IMG=%%~n"
    if /i "!IMG!"=="node.exe" (
      echo        占着 %PORT% 的是 node（PID !BUSY_PID!，/health 不通，八成是旧桥），先杀掉它
      taskkill /PID !BUSY_PID! /F >nul 2>&1
      timeout /t 1 /nobreak >nul
      set "BUSY_PID="
    ) else (
      echo        占着 %PORT% 的是 !IMG!，不是桥：先关掉它，或者改 PORT 再启动
      pause
      exit /b 2
    )
  )
)

echo [3/3] 启动服务（关掉这个窗口 = 停止服务）
if not "%HAUT_NO_BROWSER%"=="1" start "" http://%HOST%:%PORT%/
"%NODE_EXE%" server.mjs
echo.
echo 服务已退出（退出码 %ERRORLEVEL%）
pause
