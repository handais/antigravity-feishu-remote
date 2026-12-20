: ; if [ "$FEISHU_REMOTE_BRIDGE_CHILD" = "1" ]; then d=${0%/*}; [ "$d" = "$0" ] && d=.; exec node "$d/$1"; else exit 0; fi #
@echo off
if not "%FEISHU_REMOTE_BRIDGE_CHILD%"=="1" exit /b 0
node "%~dp0%1"
exit /b %ERRORLEVEL%
