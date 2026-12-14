@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动本地预览服务器：http://127.0.0.1:8765
echo 按 Ctrl+C 可随时关闭本地服务
start "" http://127.0.0.1:8765
python -m http.server 8765 --bind 127.0.0.1
