# 内部股票投资组合监控看板 (Portfolio Dashboard)

本仓库用于通过 **GitHub Pages** 向内部人员安全展示每日股票账户持股、现金余额、单位净值与盘中实时估价。

## 核心特性

1. **端到端静态加密 + 密码登录**：原始 Excel 与本地密码（`.env.publish`）已被 `.gitignore` 严格屏蔽；上传到 GitHub 的仅有 `PBKDF2-SHA256 (310,000次) + AES-256-GCM` 加密密文，浏览器本地解密，零明文泄露。
2. **网页盘中一键实时行情**：点击网页顶部「实时行情」按钮，浏览器直连腾讯财经 HTTPS 接口，毫秒级拉取当前持仓（港股 ETF/认购涡轮、A股、美股）实时盘口价并动态估算盘中总资产、盘中盈亏与实时单位净值。
3. **每日北京时间 16:20 云端自动收盘归档**：内置 GitHub Actions 定时任务（`.github/workflows/daily-close.yml`，UTC 08:20 = 北京时间每个工作日 16:20），无人值守自动拉取最新收盘价、智能跳过周末及公众假期、沿用无交易日股数与现金复算当日净值并重新加密推送更新网页。
4. **交易日手工更新 & 桌面 Excel 双向同步**：某日发生买卖调仓或银证转账时，先双击 `同步云端记录到桌面Excel.bat` 将云端前几日自动收盘记录补回桌面 Excel（自动备份原表），修改当日实际持仓与实盘现金后，双击 `一键发布到GitHub.bat` 覆盖同步即可。

## GitHub 首次启用配置（仅需操作一次）

1. 将本仓库推送至 GitHub；
2. 开启 **GitHub Pages**：`Settings -> Pages -> Deploy from a branch -> main / (root)`；
3. 开启 **每日 16:20 自动收盘**：`Settings -> Secrets and variables -> Actions -> New repository secret`，添加：
   - Name：`PORTFOLIO_PASSWORD`
   - Secret：您的内部访问密码（与本地 `.env.publish` 保持一致）。
