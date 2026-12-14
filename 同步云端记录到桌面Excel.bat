@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ========================================================
echo   从 GitHub 云端同步 16:20 自动收盘记录到桌面 Excel
echo ========================================================
echo.

git remote get-url origin >nul 2>&1
if %errorlevel% equ 0 (
    echo [1/2] 正在拉取 GitHub 最新加密收盘数据...
    git pull --rebase
)

echo [2/2] 正在备份并增量回写桌面 Excel...
python scripts\sync_to_excel.py
echo.
pause
