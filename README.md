# 豆包 Web 生图 (doubao-web-image)

通过 Playwright 自动化豆包 Web 端生成图片，SSE 数据层拦截获取无水印原图，支持 OpenClaw 技能集成。

## 特性

- **无水印原图**：SSE route 拦截直接获取 `image_ori_raw` URL，3-5MB 高清输出
- **16 种风格预设**：动漫、写实、赛博朋克、水墨、油画等
- **多种比例**：1:1、16:9、9:16 等标准比例
- **验证码自动处理**：检测验证码后通知用户手动完成，自动重发继续生成
- **保活模式**：浏览器常驻后台，复用 session，避免重复登录
- **headless → UI 自动降级**：验证码拦截时自动切换 UI 模式

## 快速开始

```bash
# 安装依赖
npm install
npx playwright install chromium

# 首次登录（仅需一次，UI 模式）
npx ts-node src/index.ts "一只猫" --ui

# 生成图片
npx ts-node src/index.ts "赛博朋克城市" --style=cyberpunk --ratio=16:9 --ui
```

## 保活模式

启动后浏览器常驻，后续通过 stdin 发送 prompt：

```bash
npx ts-node src/index.ts "初始图片" --ui --keep-alive 120
# 之后逐行输入 prompt 即可
```

## 参数

| 参数 | 说明 | 默认值 |
|------|------|--------|
| `prompt` | 生图提示词 | (必需) |
| `--ui` | 显示浏览器窗口 | false |
| `--style` | 风格预设 | 无 |
| `--ratio` | 图片比例 | 无 |
| `--output` | 保存路径 | ./generated-*.png |
| `--timeout` | 超时(ms) | 120000 |
| `--proxy` | 代理地址 | 无 |
| `--keep-alive` | 保活分钟数 | 0(关闭) |
| `--json` | JSON 输出 | false |
| `--debug` | 调试模式 | false |

## 作为 OpenClaw 技能使用

将本项目放入 OpenClaw 技能目录，`SKILL.md` 中已包含完整的指令定义。AI 助手会自动识别"生成图片"类请求并调用此技能。

## 技术架构

```
SSE Route 拦截（主）──→ image_ori_raw URL ──→ 下载原图
       │
       ↓ 失败
DOM MutationObserver（兜底）──→ img src ──→ URL 去水印 ──→ 下载
```

- `page.route()` 拦截 `/chat/completion`，透传给浏览器的同时异步读取 SSE body
- 递归扫描 JSON 提取图片 URL，优先级：raw > original > pre_watermark > preview
- 下载：APIRequestContext 主路径 + page.evaluate fetch 兜底

## License

MIT
