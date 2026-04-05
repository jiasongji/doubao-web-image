---
name: "doubao-web-image"
description: "使用 Playwright 自动化调用豆包 Web 端生图功能，支持无水印原图下载。当用户要求画图、生成图片、AI生图时（无论是否指定豆包），调用此技能。"
instructions: |
  当用户请求生成图片时（无论是否提到豆包），按以下步骤操作：

  保活模式（推荐）—— 首次调用时启动，后续复用同一浏览器进程：
  1. 检查是否有保活进程在运行（检查后台 session）
  2. 如果没有，启动保活模式（后台运行，不阻塞）
  3. 将用户的 prompt 通过 stdin 发送给保活进程
  4. 读取输出，获取生成的图片路径
  5. 将图片发送给用户

  启动保活进程：
  ```
  cd ~/.openclaw/workspace/skills/doubao-web-image && npx ts-node src/index.ts "初始prompt" --ui --keep-alive 120
  ```
  之后通过 stdin 发送新 prompt，每行一个。
  --keep-alive 120 表示 120 分钟无操作后自动退出。

  单次模式（备用）：
  ```
  cd ~/.openclaw/workspace/skills/doubao-web-image && npx ts-node src/index.ts "用户的prompt" --ui [可选参数]
  ```

  参数速查：
  --ratio: 1:1, 2:3, 3:4, 4:3, 9:16, 16:9, 或别名(手机/桌面/头像/文章/社交)
  --style: anime, realistic, watercolor, cyberpunk, chinese-ink, sketch, illustration 等
  --output: 保存路径
  --json: JSON格式输出
  --proxy: 代理地址（如 http://127.0.0.1:1666）
  --keep-alive <分钟>: 保活模式（默认60分钟）

  验证码处理：
  - 检测到验证码时程序会打印 __CAPTCHA_DETECTED__ 标记并暂停等待
  - 监控命令输出，看到标记后立即通过当前消息渠道（飞书等）通知用户：「豆包触发了验证码，请到电脑前手动完成一下」
  - 验证码解决后程序自动继续，不需要额外操作

  完成后：
  - 将图片文件发送给用户
  - 不要关闭浏览器（保活模式自动维护）
---

# 豆包 Web 生图技能 v2

通过 Playwright 自动化浏览器，利用豆包 Web 端真实环境生成图片，支持无水印原图下载。

## 快速开始

```bash
# 1. 安装依赖
cd ~/.openclaw/workspace/skills/doubao-web-image
npm install
npx playwright install chromium

# 2. 首次登录（仅需一次）
npx ts-node src/index.ts "一只猫" --ui

# 3. 正常使用
npx ts-node src/index.ts "赛博朋克城市" --style=cyberpunk --ratio=16:9
```

## 架构设计

### 去水印方案：SSE 被动监听 + DOM 兜底

本技能通过监听豆包 SSE 流数据获取无水印原图，无需任何图像处理库。

**层级 1: SSE Response Listener（主）**

在浏览器导航前注册 `page.on('response')` 监听器，被动捕获 `/chat/completion` 的 SSE 响应。
SSE 流中包含完整的图片元数据，解析后提取 `image_ori_raw.url`（无水印原图 URL）。

关键设计：
- **必须在 `page.goto()` 前注册**，否则会错过 SSE 连接建立事件
- 不拦截路由，浏览器正常处理 SSE 流，不影响用户体验
- `response.text()` 在 SSE 流结束后自动 resolve，无需手动处理流式数据
- 禁用 Service Worker（`--disable-service-worker`）防止请求被代理

**层级 2: DOM MutationObserver（兜底）**

监听 DOM 变化，检测新出现的 `<img>` 元素。当 SSE 监听失败时作为最后手段。
内置尺寸过滤，跳过缩略图（< 200px）和头像图片。

### 图片质量优先级

```
raw > original > pre_watermark > preview
```

- **raw** (`image_ori_raw.url`) — 完全无水印原图，最高质量
- **original** (`image_ori`) — 原始质量，可能有水印
- **pre_watermark** (`image_pre_watermark`) — 预水印版本
- **preview** (`flow-imagex-sign`) — CDN 预览图，有水印

默认请求 raw 质量。如果 raw 不可用，自动降级到 original → pre_watermark → preview。

### 下载机制

主路径：Playwright `APIRequestContext`（自动继承 cookie、代理、跟随重定向）
降级路径：`page.evaluate(fetch)` + `readAsDataURL`（当 APIRequestContext 失败时）

### 为什么这个方案可持续

- **不依赖 DOM 结构**：SSE 数据层面的监听，豆包改版前端布局不影响
- **被动监听**：不劫持任何 API，不修改浏览器行为，最小侵入
- **多重冗余**：SSE + DOM 两层检测，任一层成功即可
- **可降级**：每个环节都有失败降级方案
- **质量优先**：自动选择最高质量图片 URL（raw > original > preview）

## 项目结构

```
doubao-web-image/
├── SKILL.md           # 技能描述和 OpenClaw 指令
├── package.json       # 依赖和脚本
├── tsconfig.json      # TypeScript 配置
├── src/
│   ├── index.ts       # CLI 入口 (Commander.js)
│   ├── client.ts      # 核心客户端 (Playwright + 拦截器)
│   ├── presets.ts     # 风格预设 + 比例别名
│   └── types.ts       # 类型定义
└── node_modules/      # 依赖
```

## 文件说明

### src/types.ts

定义所有接口和常量：

- `GenerateOptions` — 生图参数（prompt, quality, ratio, style, proxy, timeout 等）
- `GenerateResult` — 生图结果（success, imageUrl, localPath, imageQuality, hasWatermark, method, elapsed）
- `DownloadResult` — 下载结果（success, path, size, error）
- `IMAGE_QUALITY_RANK` — 质量等级映射

### src/presets.ts

风格预设和比例别名系统：

- 15 种内置风格，每种有中英文别名
- 7 种标准比例 + 10 个常用别名
- `resolveStyle(input)` — 将用户输入匹配到预设或构造自定义风格后缀
- `resolveRatio(input)` — 将别名解析为标准比例
- `buildPrompt(raw, style, ratio)` — 组合最终 prompt

### src/client.ts

核心实现，约 400 行：

- `DoubaoClient` 类：
  - `init()` — 启动浏览器、注册 SSE 监听器（导航前）、导航到豆包、检测登录
  - `generate()` — 重置状态 → 发送 prompt → SSE/DOM 双层检测 → 下载 → 返回结果
  - `close()` — 清理浏览器资源
- SSE 解析器：递归扫描 JSON 对象提取图片 URL + 正则兜底
- 超时预算管理：SSE(30s) + DOM(20s) 总耗时不超过配置的 timeout
- 调试快照输出到 `/tmp/doubao-web-debug/`

### src/index.ts

CLI 入口：

- Commander.js 参数解析 + 校验
- headless → UI 自动降级（登录/验证码场景）
- JSON / 人类可读双格式输出

## 参数详解

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| prompt | string | (必需) | 生图提示词 |
| --quality | raw/original/preview | raw | 期望图片质量 |
| --ratio | string | 无 | 图片比例 (1:1, 16:9, 9:16 等) |
| --style | string | 无 | 风格预设或自定义风格名 |
| --output | path | ./generated-<ts>.png | 保存路径 |
| --timeout | ms | 120000 | 超时时间 |
| --proxy | url | 无 | HTTP/SOCKS5 代理 |
| --ui | flag | false | 显示浏览器窗口 |
| --json | flag | false | JSON 格式输出 |
| --debug | flag | false | 调试模式 |
| --list-styles | flag | false | 列出所有风格 |
| --list-ratios | flag | false | 列出所有比例 |

## 风格预设

anime (动漫, 二次元) | realistic (写实, 照片, 摄影) | watercolor (水彩)
oil-painting (油画) | pixel-art (像素, 8bit) | 3d (3D, 渲染, CG)
cyberpunk (赛博朋克) | chinese-ink (水墨, 国画) | comic (漫画, 美漫)
minimalist (极简, 简约) | illustration (插画, 手绘) | gouache (水粉)
sketch (素描, 铅笔, 线稿) | ukiyoe (浮世绘) | pop-art (波普)

## 比例别名

手机/竖屏 → 9:16 | 桌面/横屏 → 16:9 | 头像 → 1:1 | 社交 → 3:4 | 文章 → 4:3

## 状态

✅ 可用。SSE route 拦截模式，直接获取 raw 原图 URL（无水印、3-5MB、约 20 秒出图）

## 已知问题

- 首次请求可能触发验证码（rate limited），UI 模式下需手动完成，完成后自动重发
- 验证码通过后，后续请求通常不会再触发
- headless 模式下验证码会导致失败（无法手动完成）

## 技术要点

- `page.route()` 拦截 `/chat/completion` 请求，透传给浏览器的同时异步读取 body
- SSE body 中包含 `image_ori_raw` 字段，直接拿到原图 URL
- URL 去水印逻辑作为 DOM 检测的兜底（`~tplv-*` 后缀处理）
- `keyboard.type()` 替代 `fill()` 兼容 React 受控组件
- 验证码检测（verifycenter iframe）+ 自动重发 prompt 机制

## 从零重建指南

如果需要从头搭建：

1. 创建 `~/.openclaw/workspace/skills/doubao-web-image/`
2. `package.json` — 依赖: commander, playwright, ts-node, typescript
3. `src/types.ts` — 接口定义
4. `src/presets.ts` — 风格/比例系统
5. `src/client.ts` — 核心：INTERCEPTOR_JS（双重拦截脚本）+ DoubaoClient
6. `src/index.ts` — CLI 入口
7. `SKILL.md` — 本文件
8. `npm install && npx playwright install chromium`

关键点：
- SSE 监听器必须在 `page.goto()` 之前注册
- 禁用 Service Worker（`--disable-service-worker`）防止请求被代理
- SSE 解析器递归搜索 `image_ori_raw.url`（无水印原图）
- DOM 兜底检测含尺寸过滤（跳过 < 200px 的缩略图）
- 双路下载（APIRequestContext > page.evaluate fetch）
- headless 失败自动 UI 重试（清理 session 后重启）
