@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
cd /d "%~dp0"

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
echo [1/2] Node: %NODE_EXE%
for /f "tokens=*" %%v in ('"%NODE_EXE%" -v') do echo        版本 %%v

echo [2/2] 启动服务（关掉这个窗口 = 停止服务）
start "" http://127.0.0.1:8790/
"%NODE_EXE%" server.mjs
echo.
echo 服务已退出（退出码 %ERRORLEVEL%）
pause
