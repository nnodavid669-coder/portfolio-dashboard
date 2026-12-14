@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ========================================================
echo   股票组合网页看板 · 手工更新 Excel 一键加密发布至 GitHub
echo ========================================================
echo.

git remote get-url origin >nul 2>&1
if %errorlevel% equ 0 (
    echo [0/4] 先同步云端最新提交，避免冲突...
    git pull --rebase
)

python scripts\build_and_encrypt.py
if %errorlevel% neq 0 (
    echo.
    echo [失败] Excel 解析或加密过程出错，已中止推送。
    pause
    exit /b 1
)

echo.
echo [4/4] 正在推送加密数据至 GitHub...
git remote get-url origin >nul 2>&1
if %errorlevel% neq 0 (
    echo [提示] 尚未绑定 GitHub 远程仓库 (origin)，加密数据已更新到本地。
    pause
    exit /b 0
)

git add data/portfolio.enc.json data/portfolio.enc.js index.html assets/ .nojekyll .gitignore README.md scripts/ .github/ .env.publish.example
git diff --cached --quiet
if %errorlevel% equ 0 (
    echo [提示] 检测到数据与代码无变化，无需重复提交。
    pause
    exit /b 0
)

for /f %%i in ('powershell -NoProfile -Command "Get-Date -Format yyyy-MM-dd_HH:mm"') do set NOW_TS=%%i
git commit -m "chore(manual): update portfolio from desktop Excel (%NOW_TS%)"
git push

if %errorlevel% equ 0 (
    echo.
    echo [成功] 已推送至 GitHub！GitHub Pages 将在约 30~60 秒内自动刷新。
) else (
    echo.
    echo [失败] git push 失败，请检查网络连接或 GitHub 登录凭证。
)
pause
