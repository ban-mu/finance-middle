# 海报服务与 Docker 部署学习文档

> 本文由 `node-mid` 项目截图整理而成，原始项目为 `inst-painter / ai-creation-node`，核心能力是「业务 JSON → 海报图片 / PDF」。  
> 同时结合 `finance-middle` 当前代码，说明哪些能力已经同步、如何对应、以及落地时的常见坑。
>
> 截图中的目录、端口、变量名属于原项目；本文在映射到 `finance-middle` 时会明确标注差异。

---

## 1. 项目定位

一句话：**服务端图片渲染工厂**。

- 输入：模板类型、业务字段、二维码内容、输出格式。
- 处理：Nunjucks 渲染 HTML → Puppeteer 打开页面 → 等待字体/图片/图表就绪 → 截图。
- 输出：PNG 或 PDF 二进制流。

典型场景：

| 场景 | 模板 | 尺寸 |
| --- | --- | --- |
| 活动横幅 | banner | 750 × 350 |
| 内容封面 | cover | 750 × 1000 |
| 直播预告 | live | 750 × 1334 |
| 投资策略 | strategy | 750 × 1200 |
| 视频封面 | video | 750 × 1000 |
| 收益图表 | charts | 750 × 1000 |

---

## 2. 技术栈

| 层 | 技术 | 版本 | 用途 |
| --- | --- | --- | --- |
| 运行时 | Node.js | 18+（截图项目为 16） | 服务端 JS 运行时 |
| Web 框架 | Express + body-parser | 4.x | REST、JSON 解析 |
| 模板引擎 | Nunjucks | 3.2.x | HTML 模板渲染 |
| 截图引擎 | Puppeteer | 23.x | 无头 Chromium 截图 / PDF |
| 图片处理 | Sharp | 0.33.x | 缩放、压缩 |
| 二维码 | qrcode | 1.5.x | DataURL 生成 |
| 主色提取 | colorthief | 2.1.x | 背景图取色 |
| 并发控制 | p-queue | 6.x | 任务队列、超时熔断 |
| 日志 | winston + morgan | 3.x / 1.x | 结构化日志、访问日志 |
| 部署 | Docker | - | 字体 + Chromium 运行库 + 应用 |
| 进程守护 | pm2（可选） | - | 容器内守护、日志 |

---

## 3. 目录结构

### 3.1 finance-middle 当前结构

```text
finance-middle/
├─ src/
│  ├─ app.js                         # 入口：Express、静态目录、全局异常、WS、优雅退出
│  ├─ config/index.js                # 端口、下游地址、Puppeteer、队列、海报等待参数
│  ├─ routes/
│  │  ├─ index.js                    # 路由总入口
│  │  └─ instPoster.js               # 海报接口：/generate、/renderPoster、/health
│  ├─ services/poster/
│  │  ├─ BrowserManager.js           # Puppeteer 单例、启动重试、崩溃恢复、上下文隔离
│  │  ├─ posterQueue.js              # p-queue：并发 8、单任务 120s 超时
│  │  ├─ posterService.js            # 参数归一化、二维码、取色、模板渲染
│  │  └─ screenshotService.js        # 等待策略、截图、二维码区域、sharp 压缩
│  ├─ assets/njk/inst/*.njk          # 6 类海报模板
│  └─ utils/logger.js                # Winston 按天轮转
└─ package.json
```

### 3.2 截图项目的参考结构

```text
inst-painter/
├─ server.js                         # 入口：Express、静态目录、全局异常兜底
├─ app/
│  ├─ routes/instPoster.js           # 核心路由：/renderPoster 全部业务逻辑
│  ├─ core/
│  │  ├─ browser-manager.js          # Puppeteer 单例、自动恢复、隔离上下文
│  │  ├─ screenshot-service.js       # 截图队列 + 完整截图管线
│  │  └─ index.js
│  ├─ utils/
│  │  ├─ file.js                     # 路径解析、dist 清理、sharp 压缩
│  │  ├─ filter.js                   # Nunjucks 自定义过滤器
│  │  ├─ liveColor.js                # 取色 → 色阶
│  │  ├─ logger.js                   # winston + morgan
│  │  ├─ tpls.js                     # 模板注册表（bizType → 模板）
│  │  └─ videoTheme.js               # 视频主题配置
│  └─ assets/
│     ├─ njk/                        # Nunjucks 渲染模板
│     ├─ html/                       # 静态 HTML 预览（与 njk 结构一致）
│     └─ image/                      # 本地图片素材
├─ Dockerfile
├─ etc/resolv.conf
├─ fonts/                            # 中文字体
└─ start.sh
```

---

## 4. 端到端渲染流程

```text
POST /api/poster/renderPoster
  { bizType, bizId, detail, pdfFlag }
        │
        ▼
[路由层]
  1. 参数归一化：type/bizType、data/detail、format/pdfFlag
  2. 生成二维码 DataURL
  3. 进入 p-queue（并发 8、超时 120s）
        │
        ▼
[posterService]
  4. 按类型预处理：直播取色、模板选择、主题色阶
  5. Nunjucks 渲染完整 HTML
        │
        ▼
[screenshotService]
  6. 创建隔离 BrowserContext + Page
  7. setContent 加载 HTML
  8. 等待字体、图片、.container、图表就绪
  9. 提取 .qrcode-container 的 boundingBox
 10. screenshot 截图 / page.pdf 导出
 11. sharp 缩放 + 压缩
        │
        ▼
[响应]
 12. 输出 PNG / PDF 二进制，附 Content-Length 与 X-Qrcode-Size
```

关键原则：

- 一次请求只做一张图，失败只影响当前任务。
- 所有等待都有超时，等待失败不阻塞整张海报。
- 浏览器进程复用，页面上下文隔离，任务结束立即释放。

---

## 5. 核心模块

### 5.1 路由层：`routes/instPoster.js`

支持两种请求格式，兼容旧调用方：

```json
// 旧格式
{ "type": "live", "data": { "title": "直播" }, "format": "png" }

// 新格式
{ "bizType": "24", "bizId": "123456", "detail": { "title": "直播" }, "pdfFlag": "1" }
```

要点：

- `type` 或 `bizType` 必填，否则 400。
- `pdfFlag` 为 `"1"`、`1`、`true` 时输出 PDF，否则 PNG。
- 响应是二进制流，不是 base64，避免并发下字符串过长。
- 设置 `Content-Type`、`Content-Length`、`Content-Disposition`、`Cache-Control: no-store`。
- 如果页面存在 `.qrcode-container`，回写 `X-Qrcode-Size`，方便业务方二次贴码。

> 截图项目的旧实现使用 `setImmediate` 先返回响应再异步渲染，导致响应头已发出后无法回写错误。  
> 新实现直接 `await`，错误可以正常返回 400/500。

### 5.2 海报业务层：`posterService.js`

#### 1）类型归一化

```js
const BIZ_TYPE_ALIAS = {
  21: 'live', 22: 'cover', 23: 'strategy',
  24: 'live', 25: 'live', 26: 'charts',
  27: 'video', 28: 'banner', 99: 'cover'
};
```

业务方传数字 `bizType` 时先映射到内部类型；内部类型直接使用 `banner/cover/live/...`。

#### 2）二维码

```js
QRCode.toDataURL(text, {
  margin: 0,
  width: type === 'live' ? 222 : 140,
  errorCorrectionLevel: 'W'
});
```

- `margin: 0` 让二维码贴边，模板自己控制留白。
- 直播海报二维码更大，远距离扫码更稳。
- `errorCorrectionLevel: 'W'` 容错约 30%，缩放/印刷后更容易识别。

#### 3）直播海报自动配色

```text
backgroundPic → axios 下载 → ColorThief 取主色 RGB
  → 与白色混合生成浅色背景
  → 与黑色混合生成点缀色
  → colorList = [浅色, 更浅, 主色, 深色]
```

模板可以直接使用：

```njk
background: linear-gradient(160deg, {{ colorList[2] or primaryColor }}, {{ colorList[3] or '#1A1A2E' }});
```

取色失败时回退 `primaryColor`，不影响渲染。

#### 3.1）视频海报主题

视频类型按 `detail.backgroundPicNum`（1-7）选择主题色，未传时使用第一套；业务也可以在 `data.primaryColor` 中直接指定，优先级最高。

#### 4）Nunjucks 自定义过滤器

| 过滤器 | 作用 |
| --- | --- |
| `filterPhoto` | 头像/图片为空或非法时回退默认值 |
| `filterCharCount` | 中文按 1、英文数字按 0.5 计数，保留 1 位小数 |
| `filterDate` | `YYYY-MM-DD HH:mm:ss` 等格式统一 |

`filterCharCount` 常用于标题长度判断：模板可以按字数切换字号或截断。

#### 5）模板选择

- 默认按 `type` 映射到 `TEMPLATE_MAP`。
- 支持 `detail.template` 覆盖，但只允许已知模板名，防止路径穿越。
- 未知类型抛出 `BAD_TYPE`，路由返回 400。

#### 6）模板数据

```js
njkEnv.render(templateFile, {
  ...data,
  ...detail,
  detail: payload,
  qrDataUrl,
  primaryColor,
  colorList,
  generatedAt
});
```

同时保留顶层字段和 `detail`，旧模板不需要改动。

### 5.3 截图管线：`screenshotService.js`

#### 1）页面隔离

每个任务通过 `BrowserManager.newPage()` 创建独立 `BrowserContext`，cookie、缓存互不污染；任务结束关闭 context。

#### 2）等待策略

按顺序等待，任何一步超时都只记录日志，不中断截图：

| 等待项 | 目的 | 超时 |
| --- | --- | --- |
| `setContent(networkidle0)` | HTML 与静态资源稳定 | 120s |
| `document.fonts.ready` | 字体加载完成，避免方块字 | 10s |
| 所有 `img` 的 load/error | 图片加载完成，失败也放行 | 10s |
| `.container` | 模板根节点存在 | 10s |
| `[data-chart-ready="true"]` | ECharts 绘制完成 | 10s |
| 自定义选择器 | 业务指定节点 | 10s |

ECharts 模板在 `chart.on('finished')` 后给容器加 `data-chart-ready="true"`，截图侧只认这个标记，不靠固定延时。

#### 3）二维码区域

```js
const element = document.querySelector('.qrcode-container');
const rect = element.getBoundingClientRect();
// extras.qrcodeSize / extras.qrcode
```

`boundingBox` 是异步结果，必须在页面稳定后再取；坐标用于二次贴码或裁剪。

#### 4）分辨率与压缩

- `deviceScaleFactor: 2` 采样，保证文字与二维码清晰。
- `clip` 固定为设计稿宽高，避免 `fullPage` 截到多余空白。
- PNG 再用 `sharp.resize(width, height)` 压回设计稿尺寸，`compressionLevel: 9` 压缩体积。
- PDF 使用 CSS 像素宽高，`printBackground: true`，只导出第 1 页。

#### 5）资源释放

```js
finally {
  await browserManager.closePage(page);
}
```

任何异常路径都必须关闭 page 和 context，否则 Chromium 会持续吃内存。

### 5.4 浏览器管理：`BrowserManager.js`

- 单例：全局只保留一个浏览器进程。
- 启动去重：`launching` 缓存进行中的 Promise，避免并发启动多个 Chromium。
- 启动重试：默认 3 次，间隔递增。
- 崩溃恢复：监听 `disconnected`，置空引用，下次任务自动重启。
- 上下文隔离：`createBrowserContext()`（Puppeteer 23+）；旧版本是 `createIncognitoBrowserContext()`。
- 优雅退出：`SIGTERM/SIGINT` 时关闭浏览器和 HTTP server。

### 5.5 并发队列：`posterQueue.js`

```js
new PQueue({
  concurrency: 8,
  timeout: 120000,
  throwOnTimeout: true
});
```

- 并发 8：限制 Chromium 同时打开的页面数。
- 120s 超时：防止异常页面永久占用队列。
- `error` / `idle` 事件写入结构化日志。
- 队列满时请求会排队，不会直接压垮内存。

### 5.6 模板规范

| 规范 | 说明 |
| --- | --- |
| 根容器 | 建议 `.container` 包裹，截图侧会等待 |
| 二维码容器 | `.qrcode-container`，用于提取尺寸 |
| ECharts | 绘制完成后设置 `data-chart-ready="true"` |
| 关闭动画 | `animation: false`，避免截到中间帧 |
| 字体 | 只用 Docker 内已安装字体，`font-family` 必须匹配 |
| 图片 | 外链图必须可访问；失败不能阻塞整张海报 |
| 尺寸 | 模板宽高与 `DEFAULT_SIZE` 保持一致 |
| 变量 | `title`、`subtitle`、`qrDataUrl`、`primaryColor`、`colorList` |

### 5.7 API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/poster/generate` | 旧格式：`{ type, data, format }` |
| POST | `/api/poster/renderPoster` | 新格式：`{ bizType, bizId, detail, pdfFlag }` |
| GET | `/api/poster/health` | 检查浏览器版本与队列状态 |

响应头：

```text
Content-Type: image/png | application/pdf
Content-Length: <字节数>
Content-Disposition: inline; filename="poster-live-<时间戳>.png"
Cache-Control: no-store
X-Qrcode-Size: 140
```

### 5.8 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `7002` | 服务端口 |
| `FINANCE_SERVER` | `http://localhost:7001` | 下游服务地址 |
| `JWT_SECRET` | `finance-secret` | WebSocket 握手鉴权 |
| `PUPPETEER_EXECUTABLE_PATH` | 空 | Docker 内指向 `/usr/bin/chromium` |
| `LOG_LEVEL` | `info` | 日志级别 |

截图项目额外使用：

| 变量 | 说明 |
| --- | --- |
| `NODE_ENV` | `development / production` |
| `REGION` | 地域标识，用于日志与环境区分 |
| `ASSETS_PATH` / `DIST_PATH` | 模板与产物目录 |
| `IMG_EXPIRE_TIME` | 产物清理周期 |
| `OCTOPUS_ENV` | 远程日志环境标识 |

---

## 6. Docker 部署

> 说明：`finance-middle` 当前尚未加入 Dockerfile，本节是参考方案。若要在本项目落地，需要新增 `Dockerfile`、`start.sh`、`.dockerignore` 和 `fonts/`。

### 6.1 为什么海报服务必须用定制镜像

Puppeteer 不是纯 JS 依赖，它需要：

1. **Chromium 可执行文件**；
2. **Chromium 运行库**：libnss3、libgbm、libatk、libxkbcommon 等；
3. **中文字体**：否则中文全部变成方块；
4. **字体缓存**：`fc-cache` 刷新后 `font-family` 才能命中；
5. **正确的 DNS / 环境变量**。

缺任何一项，常见表现是容器启动成功但截图 500、中文乱码、`No usable sandbox`、`libgbm.so.1: cannot open shared object file`。

### 6.2 Dockerfile 结构

```dockerfile
# 基础镜像：Puppeteer 23 建议 Node 18+，截图项目的 node:16 已不适用
FROM node:20-bookworm-slim

# ===== 阶段 A：中文字体 =====
# 方式一：把 fonts/ 目录下的字体复制进镜像
COPY fonts/ /usr/share/fonts/
RUN fc-cache -fv && fc-list :lang=zh

# 方式二：直接安装 Noto CJK（更简单）
# RUN apt-get update && apt-get install -y --no-install-recommends fonts-noto-cjk

# ===== 阶段 B：Chromium 运行库 =====
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
    libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
    libgbm1 libasound2 libpango-1.0-0 libcairo2 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# ===== 阶段 C：依赖与应用 =====
COPY package.json package-lock.json ./
RUN npm config set registry https://registry.npmmirror.com \
    && npm ci --omit=dev

COPY src ./src
COPY start.sh ./start.sh
RUN chmod +x ./start.sh

# ===== 阶段 D：启动 =====
ENV NODE_ENV=production \
    PORT=7002 \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium
EXPOSE 7002
ENTRYPOINT ["./start.sh"]
```

说明：

- `PUPPETEER_EXECUTABLE_PATH` 让 Puppeteer 使用系统 Chromium，避免重复下载。
- 若使用镜像内的 Chrome for Testing，需要额外配置 `PUPPETEER_DOWNLOAD_HOST`。
- `npm ci --omit=dev` 只装生产依赖；本地开发依赖不要进镜像。
- 如果 `sharp` 在目标架构安装失败，需要配置 `SHARP_BINARY_HOST` 或换 `linux/amd64` 架构。

### 6.3 start.sh

```bash
#!/bin/sh
set -e

# 容器 DNS：内网环境可覆盖
if [ -f /app/etc/resolv.conf ]; then
  cp /app/etc/resolv.conf /etc/resolv.conf
fi

# 环境区分
if [ "$1" = "dev" ]; then
  export NODE_ENV=development
else
  export NODE_ENV=production
fi

# exec 让 Node 成为 PID 1，SIGTERM 能直达进程
exec node src/app.js
```

要点：

- `exec` 不能省略，否则 PID 1 是 shell，`docker stop` 无法触发优雅退出。
- 如果使用 pm2，用 `pm2 start src/app.js --no-daemon`，同样要保证 PID 1 能收到信号。
- 环境变量通过 `docker run -e` 注入，不要在镜像里写死。

### 6.4 构建与运行

```bash
# 构建
docker build -t finance-middle:1.0 .

# 运行
docker run -d --name finance-middle \
  -p 7002:7002 \
  -e NODE_ENV=production \
  -e FINANCE_SERVER=http://host.docker.internal:7001 \
  finance-middle:1.0

# 健康检查
curl http://localhost:7002/health
curl http://localhost:7002/api/poster/health

# 生成一张海报
curl -X POST http://localhost:7002/api/poster/generate \
  -H "Content-Type: application/json" \
  -d '{"type":"live","data":{"title":"直播测试","qrText":"https://example.com"}}' \
  -o poster.png
```

### 6.5 .dockerignore

```text
node_modules
npm-debug.log
.git
.gitignore
logs
data
dist
*.png
!src/assets/**/*.png
poster-test.*
```

`COPY . .` 容易把本地 `node_modules`、日志、测试产物带进镜像，导致体积暴涨或平台不兼容。

### 6.6 Docker 上线检查清单

1. 基础镜像 Node 版本满足 Puppeteer 要求。
2. 中文字体已安装，`fc-list :lang=zh` 有输出。
3. Chromium 运行库完整，容器内能启动浏览器。
4. `PUPPETEER_EXECUTABLE_PATH` 指向正确。
5. `EXPOSE` 与 `PORT` 一致。
6. 环境变量通过 `-e` 注入，没有写死在镜像。
7. `package.json` 与 `package-lock.json` 一起复制，使用 `npm ci`。
8. `.dockerignore` 排除 `node_modules`、日志、产物。
9. 输出目录已挂载，容器重建不丢文件。
10. `ENTRYPOINT` 使用 exec 形式或脚本内 `exec`。
11. 时区与日志目录正确。
12. `docker stats` 观察内存，Chromium 并发不要超过容器限额。

---

## 7. finance-middle 本次同步的能力

| 能力 | 同步前 | 同步后 |
| --- | --- | --- |
| 请求格式 | `{ type, data, format }` | 兼容 `{ bizType, bizId, detail, pdfFlag }` |
| 二维码 | margin 1、宽度 240 | margin 0、直播 222 / 其他 140、纠错级别 W |
| 直播配色 | 固定色 / 空实现 | ColorThief 下载背景图取主色，生成 4 色色阶 |
| 视频主题 | 无 | `backgroundPicNum` 映射 7 套主题色 |
| 类型映射 | 仅字符串类型 | 数字 `bizType` 兼容映射 |
| 模板覆盖 | 仅固定映射 | 支持 `detail.template`，白名单校验 |
| Nunjucks 过滤器 | 无 | `filterPhoto`、`filterCharCount`、`filterDate` |
| 等待策略 | `networkidle0` + 字体 | 增加图片、`.container`、图表标记、自定义选择器 |
| 二维码区域 | 无 | 提取 `.qrcode-container`，回写 `X-Qrcode-Size` |
| 输出分辨率 | 2 倍采样直接返回 | 2 倍采样后压回设计稿尺寸，体积更小 |
| PDF | 支持 | 保持支持，`pdfFlag` 兼容 |
| 健康检查 | 浏览器版本 + 队列 | 保持 |
| 配置 | Puppeteer / 队列 | 新增图片、图表、选择器等待超时 |

已验证：

- `POST /api/poster/generate` 生成 750×1334 PNG，约 100 KB。
- `POST /api/poster/renderPoster` 传 `pdfFlag: "1"` 生成 PDF。
- `/api/poster/health` 可返回 Chromium 版本与队列状态。

---

## 8. 简历同步

### 8.1 项目五文案（海报部分增强版）

```text
项目五：理财业务 BFF 中间层
项目描述：面向理财 App/H5/PC 的统一 BFF 中间层，负责首页数据聚合、营销海报生成与直播间实时消息，降低多端重复对接成本。
技术栈：Node.js, Express, Axios, Puppeteer, Nunjucks, Sharp, qrcode, ColorThief, p-queue, WebSocket(ws), JWT, Winston, Docker
职责：
1. BFF 接口聚合：基于 Express 搭建中间层，使用 Promise.all 并发调用下游 banner/金刚区/热门/资产接口，按 app/pc/h5 做字段裁剪、金额格式化与空值降级，单接口失败不阻塞整体
2. 海报生成：Nunjucks 模板 + qrcode 生成二维码，Puppeteer Headless Chromium 服务端渲染截图，支持 banner/封面/直播/策略/视频/图表 6 类模板与 PNG/PDF 输出
3. 主题配色：基于 ColorThief 下载背景图提取主色，生成浅色到深色的 colorList，直播海报自动适配主题；二维码按类型设置尺寸并启用 W 级纠错
4. 截图稳定性：BrowserManager 单例管理 Chromium 生命周期，启动去重与失败重试，BrowserContext 隔离任务；截图前等待字体、图片、容器与 ECharts 就绪标记，失败图片不阻塞整张海报
5. 图片后处理：deviceScaleFactor 2 采样保证清晰度，再用 sharp 压回设计稿尺寸并压缩，控制并发下的内存与带宽
6. 并发与治理：p-queue 限制并发 8、单任务 120s 超时熔断，Winston 结构化日志与 SIGTERM 优雅退出；二维码区域通过 boundingBox 回写尺寸
7. WebSocket 直播聊天：基于 ws 实现房间广播与 join/chat 协议，JWT 握手鉴权，30s 服务端 ping/pong 与应用层心跳，1 秒 20 条滑动窗口限流；消息持久化交由下游 REST
```

### 8.2 如果 Docker 已在 finance-middle 实际落地

在职责最后加一条：

```text
Docker 部署：Node 基础镜像内置中文字体与 Chromium 运行库，配置国内 npm / Puppeteer 镜像源；start.sh 注入环境变量并使用 exec 让 Node 成为 PID 1，容器可正常接收 SIGTERM 并优雅退出
```

### 8.3 如果只是了解，不写在职责里

把技术栈里加：

```text
了解 Docker 镜像构建与容器化部署，熟悉中文字体、Chromium 运行库与 Puppeteer 在容器内的常见问题
```

不要在没有落地 Dockerfile 的项目里写「负责 Docker 部署」，面试追问会露馅。

---

## 9. 常见坑点

### 9.1 海报渲染

1. **`setImmediate` 先返回响应**  
   响应头一旦发出，后续错误无法回写，客户端只能收到空图。新项目直接 `await`，让错误正常返回 400/500。

2. **2 倍采样后忘记压回尺寸**  
   `deviceScaleFactor: 2` 会得到 1500×2668 的图；如果不 resize，文件体积是设计稿的 4 倍。截图项目用 sharp 压回 1/2，本项目同样处理。

3. **PDF 尺寸单位**  
   `page.pdf` 使用 CSS 像素宽高，不要传设计稿的 2 倍值，否则 PDF 页面会翻倍。

4. **单张图片失败阻塞整张海报**  
   图片 `load` 和 `error` 都要 resolve；只监听 `load` 会让等待一直挂到超时。

5. **`waitForSelector` 选择器不可靠**  
   不要等一个可能不存在的节点；ECharts 用 `data-chart-ready="true"`，容器用 `.container`，并且所有等待都要 catch。

6. **队列无上限**  
   Chromium 页面是内存大户，必须限制并发（本项目 8）并设置超时（120s）。

7. **路径依赖 `require.main.filename`**  
   在不同启动方式下入口文件位置可能变化，模板与产物目录建议用 `path.resolve(__dirname, ...)`。

8. **WebP 参数不是万能**  
   `&f=webp` 需要图床支持；不支持时可能返回 404。要么确认图床能力，要么保留原图回退。

9. **Puppeteer API 版本变化**  
   `createIncognitoBrowserContext` 在 Puppeteer 23 改为 `createBrowserContext`，升级时必须做兼容。

10. **模板路径与后缀**  
    模板名、`.njk` 后缀、目录层级任何一处不一致都会渲染失败；建议白名单校验并记录实际模板名。

11. **字体缺失导致方块字**  
    本地有字体不代表容器有；Docker 内必须安装字体并 `fc-cache`，`font-family` 要与已安装字体名一致。

12. **文本溢出**  
    标题、主播名、描述长度不可控；用 `filterCharCount` 统计并按字数切换字号或截断，避免撑破布局。

13. **二维码尺寸与坐标**  
    `boundingBox` 是异步的，必须在页面稳定后取；截图 `clip` 坐标以 CSS 像素为单位。

### 9.2 Docker

1. `COPY . .` 被 `.dockerignore` 影响，模板或字体可能没进镜像。
2. `EXPOSE` 只是声明，实际端口以 `PORT` 为准，两者要一致。
3. 没有安装中文字体，海报中文全部方块。
4. Chromium 运行库缺失，启动报 `libgbm.so.1`、`libnss3.so` 等错误。
5. 环境变量没注入，容器内连不上下游服务。
6. 输出目录没挂载，容器重启后产物丢失。
7. npm / Puppeteer / sharp 下载慢，需要配置镜像源。
8. `ENTRYPOINT` 用 shell 形式，信号无法直达 Node，`docker stop` 会等 10 秒超时。
9. 把本地 `node_modules` 复制进镜像，平台不一致导致启动失败。
10. 没有清理 `apt` 缓存，镜像体积白白增大。
11. 构建架构与运行架构不一致（Apple Silicon 构建、amd64 运行）。
12. 日志没有挂载，出问题无法回溯。

### 9.3 快速排查顺序

```text
1. GET /health                      → 服务是否活着
2. GET /api/poster/health           → Chromium 是否能启动
3. 查看队列 pending / size           → 是否被长任务占满
4. 查看日志 screenshot done / error  → 卡在哪一步
5. 本地 node 直接渲染模板             → 排除模板语法问题
6. 浏览器手动打开渲染后的 HTML        → 排除资源/字体问题
```

---

## 10. 面试问答

### Q1：为什么用 Puppeteer，不直接用 Canvas？

海报是设计稿驱动的复杂布局，Canvas 需要手写每一条文案、图片、圆角和渐变，改版成本高。Puppeteer 直接复用 HTML/CSS 与 Nunjucks 模板，设计改版只改模板；同时支持 PDF 输出与 Web 字体。

### Q2：怎么保证截图不空白、不截到半张？

三层保障：`setContent` 等 `networkidle0`；再等字体、图片、容器与图表标记；最后用固定 `clip` 截取设计稿区域。所有等待都有超时，失败只记录日志，避免永久挂起。

### Q3：并发高了怎么办？

浏览器进程单例复用，页面用独立 BrowserContext 隔离；p-queue 限制并发 8、单任务 120s 超时；超时任务直接失败，避免占满内存。需要更高吞吐时再横向扩容容器。

### Q4：为什么 Docker 里中文会变方块？

容器内没有中文字体，Chromium 找不到 `font-family` 对应字体。解决方式是复制字体到 `/usr/share/fonts/` 或安装 `fonts-noto-cjk`，执行 `fc-cache -fv`，并确保模板字体名与已安装字体一致。

### Q5：二维码尺寸怎么确定的？

根据海报类型设置：直播海报 222px，其他 140px；`margin: 0` 由模板控制留白；纠错级别 W。页面里用 `.qrcode-container` 标记区域，截图后通过 `getBoundingClientRect` 回写尺寸。

### Q6：为什么用 p-queue，不用 Promise.all？

`Promise.all` 无法限制并发，也无法给单个任务设超时。p-queue 可以限制并发数、任务超时、队列长度，并暴露 `size/pending` 做健康检查。

### Q7：新增一种海报类型要改哪些地方？

1. 新增 `.njk` 模板；
2. 在 `TEMPLATE_MAP` 注册类型与文件名；
3. 在 `DEFAULT_SIZE` 增加尺寸；
4. 如需取色/特殊字段，在 `posterService` 增加预处理；
5. 补一条接口测试，确认 PNG/PDF 都能输出。

### Q8：如何避免模板注入或路径穿越？

模板名只允许白名单内的值；`detail.template` 先 `path.basename` 再去后缀，不在 `TEMPLATE_MAP` 中直接忽略。Nunjucks 关闭 `autoescape` 是因为模板由服务端维护，不接受用户上传模板。

---

## 11. 代码索引

| 内容 | 路径 |
| --- | --- |
| 海报路由 | [src/routes/instPoster.js](src/routes/instPoster.js) |
| 海报业务 | [src/services/poster/posterService.js](src/services/poster/posterService.js) |
| 截图管线 | [src/services/poster/screenshotService.js](src/services/poster/screenshotService.js) |
| 浏览器管理 | [src/services/poster/BrowserManager.js](src/services/poster/BrowserManager.js) |
| 并发队列 | [src/services/poster/posterQueue.js](src/services/poster/posterQueue.js) |
| 模板目录 | [src/assets/njk/inst](src/assets/njk/inst) |
| 全局配置 | [src/config/index.js](src/config/index.js) |
| 日志 | [src/utils/logger.js](src/utils/logger.js) |
