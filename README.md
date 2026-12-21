# RiskChart Pro（币安看盘 + 可变亏损风控 + 5:3:2 金字塔滚仓）

零依赖极简架构（Python 3 标准库 + HTML5 Canvas），镜像仅 ~79MB，内置 GitHub Actions 自动构建 `linux/amd64` + `linux/arm64` 双架构镜像并推送至 GHCR，适合直接在 **1Panel** 一键粘贴部署。

---

## 方式一：1Panel 直接粘贴部署（拉取预构建镜像，最简单）

### 首次发布镜像到你的 GitHub（只需做一次）
1. 在 GitHub 新建仓库（例如 `jon9527/binance-risk-chart`），把本目录推送上去：
   ```bash
   git remote add origin https://github.com/jon9527/binance-risk-chart.git
   git push -u origin main
   ```
2. 推送后 GitHub Actions 会自动运行（无需配置任何 Secret），约 40 秒后自动发布双架构镜像：
   `ghcr.io/jon9527/binance-risk-chart:latest`
3. 打开 GitHub 仓库右侧 **Packages → `binance-risk-chart` → Package settings → Change visibility → Public**（设为公开后，1Panel 无需登录即可直接拉取）。

### 在 1Panel 里一键部署
打开 **1Panel → 容器 → 编排 → 创建编排**，直接复制 [docker-compose.1panel.yml](./docker-compose.1panel.yml) 内容粘贴启动：

```yaml
services:
  riskchart:
    image: ghcr.io/jon9527/binance-risk-chart:latest
    container_name: binance-risk-chart
    restart: unless-stopped
    ports:
      - "3100:3100"
    volumes:
      - ./data:/data
    environment:
      - DATA_DIR=/data
      - TZ=Asia/Shanghai
```

> **仅限 Tailscale 内网访问小技巧**：把 `ports` 改成 `-"100.x.x.x:3100:3100"`（填入新 VPS 的 `tailscale ip -4`），或者在 1Panel 面板里配合防火墙不放行公网 3100 端口即可。

---

## 方式二：换新 VPS 迁移交易日志

只需把旧 VPS 上的 `data/journal.json` 拷到新 VPS 的编排目录 `./data/journal.json`，重建/启动容器即可保留全部历史交易计划与胜率统计。
