@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ====================================================================
echo   股票组合看板 · 同步桌面 Excel 到 Supabase 云数据库 & 加密备份
echo ====================================================================
echo.

git remote get-url origin >nul 2>&1
if %errorlevel% equ 0 (
    echo [0/5] 先同步 GitHub 远端代码，避免冲突...
    git pull --rebase
)

python scripts\build_and_encrypt.py
if %errorlevel% neq 0 (
    echo.
    echo [失败] Excel 解析、云库同步或加密过程出错，已中止推送。
    pause
    exit /b 1
)

echo.
echo [5/5] 正在同步离线加密备份至 GitHub...
git remote get-url origin >nul 2>&1
if %errorlevel% neq 0 (
    echo [提示] 尚未绑定 GitHub 远程仓库 (origin)，云数据库与本地密文已更新。
    pause
    exit /b 0
)

git add data/portfolio.enc.json data/portfolio.enc.js index.html assets/ .nojekyll .gitignore README.md scripts/ .github/ supabase/ .env.publish.example
git diff --cached --quiet
if %errorlevel% equ 0 (
    echo [完成] 云端数据库已实时更新生效！仓库静态代码无变化，无需额外提交。
    pause
    exit /b 0
)

for /f %%i in ('powershell -NoProfile -Command "Get-Date -Format yyyy-MM-dd_HH:mm"') do set NOW_TS=%%i
git commit -m "chore(manual): sync portfolio snapshot from desktop Excel (%NOW_TS%)"
git push

if %errorlevel% equ 0 (
    echo.
    echo [成功] 已完成 Supabase 云数据库全量同步与 GitHub 离线密文备份！
) else (
    echo.
    echo [提示] Supabase 云数据库已更新成功，但 git push 失败，请检查网络连接。
)
pause
