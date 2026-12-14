# 内部股票投资组合监控看板 (Portfolio Dashboard)

本仓库用于通过 **GitHub Pages** 向内部人员安全展示每日股票账户持股、现金余额、单位净值与风控回撤看板。

## 安全机制

- **零明文上云**：原始 Excel 文件与本地密码配置（`.env.publish`）均已被 `.gitignore` 严格屏蔽，绝不会提交至 Git 仓库。
- **端到端静态加密**：`data/portfolio.enc.json` 在本地由 `PBKDF2-HMAC-SHA256`（310,000 次迭代）+ `AES-256-GCM` 认证加密生成。
- **浏览器本地解密**：内部人员访问网页并输入正确密码后，浏览器使用原生 Web Crypto API 在本地完成解密渲染，密码永不上传至任何服务器。

## 日常更新流程（10 秒完成）

1. 每日收盘照常更新桌面上的 `每日股票账户持股与现金余额记录表.xlsx` 并保存；
2. 双击运行本目录下的 **`一键发布到GitHub.bat`**；
3. 脚本自动复算校验、AES-256 加密并推送至 GitHub，约 30 秒后 GitHub Pages 自动刷新。

## 修改访问密码

打开本机 `.env.publish`（未上传至 Git），修改 `PORTFOLIO_PASSWORD=...` 后再次双击 **`一键发布到GitHub.bat`** 即可全局生效。
