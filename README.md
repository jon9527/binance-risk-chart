# RiskChart Pro（全市场看盘 + 可变亏损风控 + 5:3:2 金字塔滚仓 + 概率模拟）

零外部依赖（纯 Python 3 标准库 + 原生 HTML/CSS/Canvas JS），支持 **币安 U 本位永续（含黄金等 TradFi 永续）/ 币安现货 / 美股 ETF**，内置 24/7 VPS Telegram 预警与概率模拟器。Docker 镜像仅 ~80 MB，支持 `linux/amd64` + `linux/arm64` 双架构。

---

## 一、部署方式

### 方式 A：源码 Docker Compose 部署（推荐，支持本地改完即构建）

1. 克隆仓库并创建 `.env`（复制自 `.env.example`）：
   ```bash
   git clone https://github.com/jon9527/binance-risk-chart.git
   cd binance-risk-chart
   cp .env.example .env
   ```
2. 编辑 `.env`，填入当前 VPS 的 Tailscale IP（仅内网可见，公网零暴露）：
   ```bash
   # 用 tailscale ip -4 查看当前机器的 Tailscale IP；若需公网监听则改为 0.0.0.0
   BIND_HOST=<YOUR_VPS_TAILSCALE_IP>
   PORT=3100
   ```
3. 构建并启动容器：
   ```bash
   docker compose up -d --build
   curl -sS http://<YOUR_VPS_TAILSCALE_IP>:3100/api/health
   # 预期返回：{"ok": true, "ts": ...}
   ```
4. （可选）配置 Tailscale Serve 自动 HTTPS + HTTP/2（避开 `443` 端口以免与代理服务冲突，固定用 `8443`）：
   ```bash
   tailscale serve --bg --https=8443 http://<YOUR_VPS_TAILSCALE_IP>:3100
   ```
   完成后即可通过 `https://<your-hostname>.tailxxxx.ts.net:8443/` 安全访问。

### 方式 B：1Panel 预构建镜像一键部署

推送至 `main` 后 GitHub Actions 会自动构建 `linux/amd64` + `linux/arm64` 镜像到 `ghcr.io/jon9527/binance-risk-chart:latest`。在 **1Panel → 容器 → 编排 → 创建编排** 粘贴 [docker-compose.1panel.yml](./docker-compose.1panel.yml) 即可启动：

```yaml
services:
  riskchart:
    image: ghcr.io/jon9527/binance-risk-chart:latest
    container_name: binance-risk-chart
    restart: unless-stopped
    ports:
      - "100.x.x.x:3100:3100"   # 替换为新 VPS 的 tailscale ip -4
    volumes:
      - ./data:/data
    environment:
      - DATA_DIR=/data
      - TZ=Asia/Shanghai
```

---

## 二、数据与缓存存储架构（换机前必看）

系统严格区分 **“服务端持久化业务数据”** 与 **“纯加速缓存”**，换电脑、换浏览器、清缓存或换 VPS 均不会丢失核心配置。

### 1. 服务端数据（宿主机 `./data/` 挂载至容器 `/data/`）

| 文件 / 目录 | 内容说明 | 换 VPS 时是否需要迁移 |
| :--- | :--- | :---: |
| **`profiles.json`** | 所有品种独立风控框、仓位/杠杆、画线、自选列表、推送列表、全局 UI 偏好（`__prefs__`） | **必须迁移** |
| **`alerts.json`** | 全部手动到价预警线（24/7 VPS 监控） | **必须迁移** |
| **`telegram.json`** | Telegram Bot Token、Chat ID 与推送规则开关（**敏感凭证，严禁上传 Git**） | **必须迁移** |
| **`journal.json`** | 交易日志与历史统计记录 | **必须迁移** |
| **`tg_state.json`** | 已触发信号去重时间戳（避免重复推送同一根 K 线） | **建议迁移**（漏迁仅可能重推最近一根） |
| `cache/` | 服务端历史 K 线磁盘缓存（自动清理 >14 天旧文件） | **无需迁移**（新机自动按需重建） |

### 2. 浏览器本地存储（客户端缓存，**完全无需迁移**）

| 存储引擎 | 键名 / 库名 | 作用 | 换电脑 / 换浏览器 / 换域名影响 |
| :--- | :--- | :--- | :--- |
| **IndexedDB** | `riskchart_kline_cache_v1`（`charts` 表） | 纯只读 K 线加速缓存（最多 60 个最近查看的品种/周期，配 `?since=` 增量同步） | **零影响、无需迁移**。换设备或换域名后首次打开会自动重新沉淀本地缓存，**绝不存放任何交易配置或画线**。 |
| **sessionStorage** | `rc_chart_snap_v1`、`rc_wl_quotes_v1` | 当前标签页 0ms 刷新快照 | **零影响**，关闭标签页自动释放。 |
| **localStorage** | `riskchart_pro_prefs_v2`、`riskchart_symbol_profiles_v1`、`rc_catalog_v1_*` | 前端离线镜像与品种目录缓存 | **零影响**，新设备访问新 VPS 时会自动从 `/api/profiles` 同步恢复服务端全量配置。 |

> **双保险机制**：前端面板「滚仓与设置 → 模式与设置」内置了 **「⬇ 导出配置备份 / ⬆ 导入恢复」**，可随时把全部单币配置、风控框、画线和偏好导出为本地 JSON 文件留档。

---

## 三、换新 VPS / Docker 零故障迁移步骤（SOP）

按以下 6 步操作，5 分钟即可无损切到新 VPS，且不会触发 Telegram 重复推送或端口启动报错：

### 第 1 步：在旧 VPS 打包业务数据（排除 `cache/`，总大小仅几十 KB）
```bash
cd /path/to/binance-risk-chart
tar -czf ~/riskchart-data-backup.tar.gz -C ./data --exclude='cache' .
```

### 第 2 步：在新 VPS 拉取代码并恢复 `./data/`
```bash
git clone https://github.com/jon9527/binance-risk-chart.git
cd binance-risk-chart
mkdir -p ./data/cache
tar -xzf ~/riskchart-data-backup.tar.gz -C ./data
chmod 600 ./data/telegram.json 2>/dev/null || true
```

### 第 3 步：更新 `.env` 为新 VPS 的 Tailscale IP（关键避坑！）
> **⚠️ 常见坑**：切勿直接照搬旧 VPS 的 `.env`！如果 `BIND_HOST` 仍是旧机器的 Tailscale IP，Docker 启动会直接报 `Cannot assign requested address`。

```bash
NEW_TS_IP=$(tailscale ip -4)
cat > .env <<EOF
BIND_HOST=${NEW_TS_IP}
PORT=3100
EOF
```

### 第 4 步：启动新容器并做 4 项验收
```bash
docker compose up -d --build
sleep 2

# 1. 健康检查（需返回 {"ok": true, ...}）
curl -sS "http://${NEW_TS_IP}:3100/api/health"

# 2. 确认 profiles 已加载（能看到你的品种与 __prefs__）
curl -sS "http://${NEW_TS_IP}:3100/api/profiles" | head -c 200; echo ""

# 3. 演练 Telegram 简报接口（dryRun: true 不会发真消息，用于验证读取正常）
curl -sS -X POST -H "Content-Type: application/json" -d '{"dryRun":true}' \
  "http://${NEW_TS_IP}:3100/api/telegram/sim-digest" | head -c 200; echo ""

# 4. 开启 Tailscale HTTPS（可选，保留原 8443 习惯）
tailscale serve --bg --https=8443 "http://${NEW_TS_IP}:3100"
```

### 第 5 步：立即停掉旧 VPS 容器（防止双机重复推 Telegram！）
新机验证通过后，**立刻**到旧 VPS 停止原容器，避免两台机器同时跑 24/7 监控线程发两遍 Telegram 预警：
```bash
# 在旧 VPS 执行
cd /path/to/binance-risk-chart && docker compose down
```

### 第 6 步：更新客户端访问入口（如适用）
- 浏览器访问新地址（如 `https://<new-host>.tailxxxx.ts.net:8443/`），首次打开会自动从新 VPS 拉回所有自选、画线、风控框与设置，并自动在浏览器重新建立 `IndexedDB` 缓存。
- 若客户端代理（如 Sing-box）配置了针对旧 VPS Tailscale 域名/IP（`8443/3100`）的 VLESS 加速分流规则，将规则里的旧域名、`ip_cidr` 和 `override_address` 同步改为新 VPS 对应值并通过 `sing-box check` 校验即可。
