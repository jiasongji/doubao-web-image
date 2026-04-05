#!/usr/bin/env ts-node

import { Command } from 'commander';
import * as path from 'path';
import * as fs from 'fs';
import { createInterface } from 'readline';
import { DoubaoClient } from './client';
import { GenerateOptions, GenerateResult } from './types';
import { listStyles, listRatios } from './presets';

function parseArgs(): GenerateOptions & {
  json: boolean;
  listStyles: boolean;
  listRatios: boolean;
  keepAlive: number; // 保活分钟数，0=不保活
} {
  const program = new Command();

  program
    .name('doubao-image')
    .description('豆包 Web 端自动化生图工具（支持无水印原图下载）')
    .argument('[prompt]', '生图提示词')
    .option('--ui', '显示浏览器窗口（首次登录或过验证码时使用）', false)
    .option('--quality <value>', '期望图片质量: raw(无水印) | original | preview', 'raw')
    .option('--ratio <value>', '图片比例 (如 1:1, 16:9, 9:16, 手机, 桌面)')
    .option('--style <value>', '风格预设 (如 anime, realistic, 水墨) 或自定义风格名')
    .option('--output <path>', '图片保存路径 (默认: ./generated-<timestamp>.png)')
    .option('--timeout <ms>', '生图超时时间 (毫秒)', '120000')
    .option('--proxy <url>', 'HTTP/SOCKS5 代理地址 (如 http://127.0.0.1:1666)')
    .option('--debug', '输出调试信息', false)
    .option('--json', '以 JSON 格式输出结果', false)
    .option('--list-styles', '列出所有可用风格预设', false)
    .option('--list-ratios', '列出所有可用比例', false)
    .option('--keep-alive <minutes>', '保活模式：浏览器常驻后台，从 stdin 读取 prompt (默认关闭)', '0');

  program.parse();
  const opts = program.opts();

  if (opts.quality && !['preview', 'original', 'raw'].includes(opts.quality)) {
    console.error(`错误: --quality 必须是 preview / original / raw，收到: ${opts.quality}`);
    process.exit(1);
  }

  const timeout = parseInt(opts.timeout, 10);
  if (isNaN(timeout) || timeout < 5000) {
    console.error('错误: --timeout 必须大于 5000ms');
    process.exit(1);
  }

  const keepAlive = parseInt(opts.keepAlive, 10) || 0;

  return {
    prompt: program.args[0]?.trim() || '',
    ui: opts.ui,
    quality: opts.quality as 'preview' | 'original' | 'raw',
    ratio: opts.ratio,
    style: opts.style,
    output: opts.output ? path.resolve(opts.output) : undefined,
    timeout,
    proxy: opts.proxy,
    debug: opts.debug,
    json: opts.json,
    listStyles: opts.listStyles,
    listRatios: opts.listRatios,
    keepAlive,
  };
}

function output(result: GenerateResult, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(result));
    return;
  }

  if (result.success) {
    const qualityTag = result.imageQuality === 'raw'
      ? '✅ 无水印原图'
      : result.imageQuality === 'original'
      ? '⚠️ 原图（可能有水印）'
      : '⚠️ 预览图（有水印）';
    console.log(`✅ 生成成功`);
    console.log(`   图片: ${result.localPath}`);
    console.log(`   质量: ${qualityTag}`);
    console.log(`   检测: ${result.method === 'sse' ? '数据拦截' : 'DOM检测'}`);
    console.log(`   耗时: ${result.elapsed}ms`);
  } else {
    console.log(`❌ 生成失败: ${result.error}`);
  }
}

// ── 单次模式 ─────────────────────────────────────────────────────

async function singleMode(args: ReturnType<typeof parseArgs>): Promise<void> {
  const options: GenerateOptions = {
    prompt: args.prompt,
    quality: args.quality,
    ratio: args.ratio,
    style: args.style,
    output: args.output,
    timeout: args.timeout,
    proxy: args.proxy,
    ui: args.ui,
    debug: args.debug,
  };

  const client = new DoubaoClient({ debug: args.debug, silent: args.json });
  let result: GenerateResult = { success: false, elapsed: 0, error: '未知错误' };

  try {
    await client.init(options);
    result = await client.generate(options);

    // 非 UI 模式且可能触发了验证码，自动 UI 重试
    if (!result.success && !options.ui) {
      const err = result.error || '';
      if (err.includes('超时') || err.includes('验证') || err.includes('拦截')) {
        console.log('\n可能触发了验证码，正在以 UI 模式重试...');
        await client.close();
        const uiClient = new DoubaoClient({ debug: args.debug, silent: args.json });
        try {
          await uiClient.init({ ...options, ui: true });
          result = await uiClient.generate(options);
        } finally {
          await uiClient.close();
        }
        output(result, args.json);
        return;
      }
    }
  } catch (error: any) {
    if (error.message === 'LOGIN_REQUIRED') {
      console.log('\n需要登录，正在以 UI 模式重启...\n');
      await client.close();
      const uiClient = new DoubaoClient({ debug: args.debug, silent: args.json });
      try {
        await uiClient.init({ ...options, ui: true });
        result = await uiClient.generate(options);
      } catch (retryError: any) {
        result = { success: false, elapsed: 0, error: retryError.message || String(retryError) };
      } finally {
        await uiClient.close();
      }
    } else {
      result = { success: false, elapsed: 0, error: error.message || String(error) };
    }
  } finally {
    await client.close();
  }

  output(result, args.json);
  if (!result.success) process.exitCode = 1;
}

// ── 保活守护模式 ─────────────────────────────────────────────────

async function keepAliveMode(args: ReturnType<typeof parseArgs>): Promise<void> {
  const options: GenerateOptions = {
    prompt: args.prompt,
    quality: args.quality,
    ratio: args.ratio,
    style: args.style,
    output: args.output,
    timeout: args.timeout,
    proxy: args.proxy,
    ui: args.ui,
    debug: args.debug,
  };

  const client = new DoubaoClient({
    debug: args.debug,
    silent: false,
    onCaptcha: () => {
      // 验证码标记输出（供 OpenClaw 识别）
      console.log('__CAPTCHA_DETECTED__');
      console.error('__CAPTCHA_DETECTED__');
    },
  });

  try {
    await client.init(options);
    client.startKeepAlive(20 * 60 * 1000); // 每 20 分钟刷新页面

    // 如果命令行带了 prompt，先生成一张
    if (args.prompt) {
      const result = await client.generate(options);
      output(result, args.json);
    }

    console.log(`\n🟢 保活模式已启动（${args.keepAlive}分钟），等待新指令...`);
    console.log('输入 prompt 生成图片，输入 quit/exit 退出\n');

    // 从 stdin 读取 prompt，逐行处理
    const rl = createInterface({ input: process.stdin });

    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const idleTimeout = args.keepAlive * 60 * 1000;

    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        console.log(`⏰ 保活超时（${args.keepAlive}分钟无操作），自动退出`);
        client.stopKeepAlive();
        client.close().then(() => process.exit(0));
      }, idleTimeout);
    };

    resetIdle();

    rl.on('line', async (line: string) => {
      const prompt = line.trim();
      if (!prompt) return;
      if (prompt === 'quit' || prompt === 'exit') {
        console.log('正在退出...');
        client.stopKeepAlive();
        await client.close();
        process.exit(0);
      }

      // 支持 JSON 格式指令: {"prompt":"...", "ratio":"16:9", "style":"anime"}
      let genOptions: GenerateOptions = { ...options, output: undefined };
      try {
        const parsed = JSON.parse(prompt);
        if (parsed.prompt) {
          genOptions = { ...options, ...parsed, output: undefined };
        } else {
          genOptions.prompt = prompt;
        }
      } catch {
        genOptions.prompt = prompt;
      }

      // 生成时间戳文件名
      if (!genOptions.output) {
        const ts = Date.now().toString(36);
        genOptions.output = path.resolve(process.cwd(), `generated-${ts}.png`);
      }

      try {
        const result = await client.generate(genOptions);
        output(result, args.json);
        if (!result.success) process.exitCode = 1;
      } catch (error: any) {
        console.log(`❌ 生成失败: ${error.message}`);
      }

      resetIdle();
    });

    rl.on('close', async () => {
      console.log('stdin 关闭，退出...');
      client.stopKeepAlive();
      await client.close();
      process.exit(0);
    });

  } catch (error: any) {
    console.error('启动失败:', error.message);
    process.exit(1);
  }
}

// ── 入口 ─────────────────────────────────────────────────────────

async function main() {
  const args = parseArgs();

  if (args.listStyles) {
    console.log('可用风格:');
    listStyles().forEach((s) => console.log(`  - ${s}`));
    return;
  }
  if (args.listRatios) {
    console.log('可用比例:');
    listRatios().forEach((r) => console.log(`  - ${r}`));
    return;
  }

  if (args.keepAlive > 0) {
    // 保活模式
    await keepAliveMode(args);
  } else {
    // 单次模式
    if (!args.prompt) {
      if (args.json) {
        console.log(JSON.stringify({ success: false, error: '请提供生图提示词', elapsed: 0 }));
      } else {
        console.error('错误: 请提供生图提示词。用法: doubao-image "你的描述"');
      }
      process.exitCode = 1;
      return;
    }
    await singleMode(args);
  }
}

main().catch((error) => {
  console.error('Fatal:', error);
  process.exit(1);
});
