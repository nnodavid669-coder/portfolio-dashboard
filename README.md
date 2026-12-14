# 内部股票投资组合监控看板 (Portfolio Dashboard)

本系统采用 **GitHub Pages 前端 + Supabase PostgreSQL 云数据库 + 每日 16:20 自动收盘归档** 架构，面向内部人员安全实时展示每日股票账户持股、现金余额、单位净值与盘中实时估值。

## 核心特性

1. **云端数据库与严格安全隔离**：全部账本数据存储在 Supabase PostgreSQL（所有数据表开启 RLS 并彻底关闭匿名访问权限），通过 Edge Function `portfolio-api` 执行服务端 PBKDF2-SHA256 密码核验并签发 7 天 HMAC-SHA256 会话令牌，浏览器零明文密码存储，仓库零明文泄露。
2. **打开即自动显示实时行情（免点击）**：登录进入看板后，浏览器自动直连腾讯财经 HTTPS 接口拉取当前持仓（港股杠杆 ETF / 认购涡轮 / A股 / 美股）实时盘口价，每 30 秒静默自动刷新，4 张 ECharts 走势图同步绘出今日实时节点。
3. **每日北京时间 16:20 自动收盘写库**：内置 GitHub Actions 定时任务（`.github/workflows/daily-close.yml`，UTC 08:20 = 北京时间工作日 16:20），无人值守触发云端接口抓收盘价直接写入 PostgreSQL 并按份额净值法重算，智能跳过休市日并自动保护当日已手工录入的交易记录。
4. **网页端在线录入交易 + 桌面 Excel 双向同步**：
   - **在线秒改**：某日发生买卖调仓或银证转账时，直接点击网页顶部「**录入交易**」，支持一键「复制上日持仓」与「自动填入最新价」，保存即直写 PostgreSQL 并全周期重算；
   - **Excel 同步**：若需在桌面 Excel 批量修订，双击 `一键发布到GitHub.bat` 即可同步全量覆盖至云库；如需把每日 16:20 自动收盘及网页端新增记录存档回桌面 Excel，双击 `同步云端记录到桌面Excel.bat`（自动备份原表再增量补录）。

## 线上地址与配置

- 线上看板：`https://nnodavid669-coder.github.io/portfolio-dashboard/`
- 每日 16:20 定时任务密钥：已在仓库 `Settings -> Secrets and variables -> Actions` 配置 `PORTFOLIO_PASSWORD`。
