: ; if [ "$FEISHU_REMOTE_BRIDGE_CHILD" = "1" ]; then printf '{}\n'; exit 0; else d=${0%/*}; [ "$d" = "$0" ] && d=.; exec node "$d/$1"; fi #
@echo off
if "%FEISHU_REMOTE_BRIDGE_CHILD%"=="1" (echo {}& exit /b 0)
node "%~dp0%1"
exit /b %ERRORLEVEL%
