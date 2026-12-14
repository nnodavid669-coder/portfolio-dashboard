@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ====================================================================
echo   从 Supabase 云数据库同步每日收盘与在线录入记录回桌面 Excel
echo ====================================================================
echo.

python scripts\sync_to_excel.py
echo.
pause
