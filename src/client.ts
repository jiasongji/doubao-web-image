import {
  chromium,
  BrowserContext,
  Page,
} from 'playwright';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { GenerateOptions, GenerateResult, DownloadResult } from './types';
import { buildPrompt, resolveRatio, resolveStyle } from './presets';

const DOUBAO_CHAT_URL = 'https://www.doubao.com/chat/';
const DEFAULT_GENERATE_TIMEOUT = 120_000;
const DEFAULT_SSE_TIMEOUT = 30_000;
const DEFAULT_DOM_TIMEOUT = 20_000;

// ─── Logger ───────────────────────────────────────────────────────

type LogLevel = 'info' | 'debug' | 'error' | 'silent';

class Logger {
  constructor(private level: LogLevel = 'info') {}

  info(msg: string) {
    if (this.level !== 'silent') console.log(msg);
  }

  debug(msg: string) {
    if (this.level === 'debug') console.log(`[debug] ${msg}`);
  }

  error(msg: string) {
    if (this.level !== 'silent') console.error(`[error] ${msg}`);
  }
}

// ─── SSE Image Parser ────────────────────────────────────────────

const QUALITY_RANK: Record<string, number> = {
  raw: 0,
  original: 1,
  pre_watermark: 2,
  preview: 3,
};

interface DetectedImage {
  url: string;
  quality: string;
}

function parseSSEImageUrls(text: string): DetectedImage[] {
  const images: DetectedImage[] = [];
  const seen = new Set<string>();

  function add(url: string, quality: string) {
    if (seen.has(url)) return;
    seen.add(url);
    images.push({ url, quality });
  }

  const lines = text.split('\n');
  for (const line of lines) {
    if (!line.startsWith('data: ')) continue;
    const jsonStr = line.substring(6).trim();
    if (!jsonStr || jsonStr[0] !== '{') continue;

    try {
      scanForImages(JSON.parse(jsonStr), 0, add);
    } catch {
      regexFallback(jsonStr, add);
    }
  }

  regexFallback(text, add);

  return images.sort((a, b) => (QUALITY_RANK[a.quality] ?? 9) - (QUALITY_RANK[b.quality] ?? 9));
}

function scanForImages(obj: any, depth: number, add: (url: string, quality: string) => void): void {
  if (!obj || depth > 20 || typeof obj !== 'object') return;

  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length && i < 200; i++) {
      scanForImages(obj[i], depth + 1, add);
    }
    return;
  }

  if (obj.image_ori_raw?.url && typeof obj.image_ori_raw.url === 'string') {
    add(obj.image_ori_raw.url, 'raw');
  }
  if (obj.image_ori?.url && typeof obj.image_ori.url === 'string') {
    add(obj.image_ori.url, 'original');
  }
  if (obj.image_pre_watermark?.url && typeof obj.image_pre_watermark.url === 'string') {
    add(obj.image_pre_watermark.url, 'pre_watermark');
  }
  if (typeof obj.image_ori_raw === 'string' && obj.image_ori_raw.startsWith('http')) {
    add(obj.image_ori_raw, 'raw');
  }
  if (typeof obj.image_ori === 'string' && obj.image_ori.startsWith('http')) {
    add(obj.image_ori, 'original');
  }

  for (const key of Object.keys(obj)) {
    const val = obj[key];
    if (typeof val === 'string' && val.includes('flow-imagex-sign') && val.startsWith('http')) {
      if (val.includes('rc_gen_image')) {
        add(val, 'preview');
      }
    } else if (typeof val === 'object' && val !== null) {
      scanForImages(val, depth + 1, add);
    }
  }
}

function regexFallback(text: string, add: (url: string, quality: string) => void): void {
  const m1 = text.match(/"image_ori_raw"\s*:\s*\{[^}]*"url"\s*:\s*"(https?:[^"]+)"/);
  if (m1) add(m1[1], 'raw');

  const m2 = text.match(/"image_ori"\s*:\s*\{[^}]*"url"\s*:\s*"(https?:[^"]+rc_gen_image[^"]*)"/);
  if (m2) add(m2[1], 'original');

  const m3 = text.match(/"(https?:\/\/[^"\s]*rc_gen_image[^"\s]*image_raw_b[^"\s]*)"/);
  if (m3) add(m3[1], 'raw');
}

// ─── DoubaoClient ────────────────────────────────────────────────

export class DoubaoClient {
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private userDataDir: string;
  private log: Logger;
  private sseImages: DetectedImage[] = [];
  private sseResolve: ((images: DetectedImage[]) => void) | null = null;
  private sseRateLimited = false;
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  private onCaptchaCallback: (() => void) | null = null;

  constructor(options: { debug?: boolean; silent?: boolean; onCaptcha?: () => void } = {}) {
    if (options.onCaptcha) this.onCaptchaCallback = options.onCaptcha;
    this.userDataDir = path.join(os.homedir(), '.doubao-web-session');
    if (!fs.existsSync(this.userDataDir)) {
      fs.mkdirSync(this.userDataDir, { recursive: true });
    }
    const level: LogLevel = options.silent
      ? 'silent'
      : options.debug
      ? 'debug'
      : 'info';
    this.log = new Logger(level);
  }

  // ── Lifecycle ──────────────────────────────────────────────────

  async init(options: GenerateOptions): Promise<void> {
    const headless = !options.ui;
    this.log.debug(`init: launching browser (headless=${headless})`);

    const launchOpts: Parameters<typeof chromium.launchPersistentContext>[1] = {
      headless,
      viewport: { width: 1280, height: 800 },
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
      args: [
        '--disable-blink-features=AutomationControlled',
        '--disable-infobars',
        '--disable-service-worker',
        '--no-sandbox',
      ],
    };

    if (options.proxy) {
      launchOpts.proxy = { server: options.proxy };
      this.log.debug(`init: proxy=${options.proxy}`);
    }

    try {
      this.context = await chromium.launchPersistentContext(
        this.userDataDir,
        launchOpts,
      );
      const pages = this.context.pages();
      this.page = pages.length > 0 ? pages[0] : await this.context.newPage();

      // 在导航前设置拦截和监听
      this.setupSSEInterceptor();
      this.setupSSEResponseListener();
      this.setupRequestListener();
      this.log.debug('init: SSE listeners active (pre-navigation)');

      this.log.debug(`init: navigating to ${DOUBAO_CHAT_URL}`);
      await this.page.goto(DOUBAO_CHAT_URL, { waitUntil: 'domcontentloaded' });

      try {
        await this.page.waitForSelector('textarea', { timeout: 8000 });
      } catch {
        this.log.debug('init: textarea not found after 8s, continuing...');
      }

      await this.ensureLogin(headless);
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  /** 启动保活定时器，定期刷新页面保持 session 有效 */
  startKeepAlive(intervalMs: number = 20 * 60 * 1000): void {
    this.stopKeepAlive();
    this.log.debug(`保活启动: 每 ${intervalMs / 1000}s 刷新一次`);
    this.keepAliveTimer = setInterval(async () => {
      if (!this.page || this.page.isClosed()) {
        this.stopKeepAlive();
        return;
      }
      try {
        await this.page.goto(DOUBAO_CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 15000 });
        this.log.debug('保活: 页面已刷新');
      } catch (e: any) {
        this.log.debug(`保活刷新失败: ${e.message}`);
      }
    }, intervalMs);
  }

  stopKeepAlive(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  async close(): Promise<void> {
    this.stopKeepAlive();
    if (this.context) {
      try {
        await this.context.close();
      } catch {
        // 忽略
      }
      this.context = null;
      this.page = null;
    }
  }

  // ── SSE Interceptor (Route-based) ──────────────────────────────

  /**
   * 使用 route 拦截 /chat/completion 的流式响应
   * 透传给浏览器的同时异步读取 body 提取图片 URL 和检测限流
   */
  private setupSSEInterceptor(): void {
    if (!this.page) return;
    this.page.route('**/chat/completion**', async (route) => {
      this.log.debug(`SSE拦截: ${route.request().method()} ${route.request().url().substring(0, 120)}`);
      const response = await route.fetch();
      this.readInterceptedStream(response).catch(e => {
        this.log.debug(`readInterceptedStream: ${e.message}`);
      });
      await route.fulfill({ response });
    });
  }

  private async readInterceptedStream(response: any): Promise<void> {
    try {
      const body = await response.body();
      const text = body.toString('utf-8');
      this.log.debug(`拦截到 SSE 响应: ${text.length} chars`);

      if (text.includes('rate limited')) {
        this.log.debug('SSE 限流检测: rate limited');
        this.sseRateLimited = true;
        if (this.sseResolve) {
          const resolve = this.sseResolve;
          this.sseResolve = null;
          resolve([]);
        }
        return;
      }

      const newImages = parseSSEImageUrls(text);
      if (newImages.length > 0) {
        this.sseImages = newImages;
        this.log.debug(`SSE 拦截: ${newImages.length} 个图片`);
        if (this.sseResolve) {
          const resolve = this.sseResolve;
          this.sseResolve = null;
          resolve(newImages);
        }
      }
    } catch (error: any) {
      this.log.debug(`readInterceptedStream: ${error.message}`);
    }
  }

  // ── SSE Response Listener (passive logging) ────────────────────

  private setupSSEResponseListener(): void {
    if (!this.page) return;
    this.page.on('response', async (response) => {
      const url = response.url();
      if (url.includes('/chat/completion')) {
        const ct = response.headers()['content-type'] || '';
        this.log.debug(`RESP: ${response.status()} ct="${ct.substring(0, 50)}" url=${url.substring(0, 150)}`);
      }
      if (url.includes('verifycenter')) {
        this.log.debug('验证码 iframe 检测到');
      }
    });
  }

  private setupRequestListener(): void {
    if (!this.page) return;
    this.page.on('request', (request) => {
      const url = request.url();
      if (url.includes('completion') && !url.includes('cdn')) {
        this.log.debug(`REQ: ${request.method()} ${url.substring(0, 120)}`);
      }
    });
  }

  private resetSSEState(): void {
    this.sseImages = [];
    this.sseResolve = null;
    this.sseRateLimited = false;
  }

  private waitForSSEImages(timeout: number): Promise<DetectedImage[] | null> {
    if (this.sseRateLimited) return Promise.resolve(null);
    if (this.sseImages.length > 0) return Promise.resolve(this.sseImages);

    return new Promise<DetectedImage[] | null>((resolve) => {
      this.sseResolve = (images: DetectedImage[]) => {
        if (images.length === 0) {
          this.sseRateLimited = true;
          resolve(null);
        } else {
          resolve(images);
        }
      };

      setTimeout(() => {
        if (this.sseResolve) {
          this.sseResolve = null;
          resolve(this.sseImages.length > 0 ? this.sseImages : null);
        }
      }, timeout);
    });
  }

  // ── Core ───────────────────────────────────────────────────────

  async generate(options: GenerateOptions): Promise<GenerateResult> {
    const start = Date.now();
    if (!this.page) throw new Error('Client not initialized');

    const style = resolveStyle(options.style);
    const ratio = resolveRatio(options.ratio);
    const prompt = buildPrompt(options.prompt, style, ratio);
    const timeout = options.timeout || DEFAULT_GENERATE_TIMEOUT;

    this.log.info(
      `生图中: "${options.prompt}"${style || ''}${ratio ? ` ${ratio}` : ''}`,
    );

    try {
      this.resetSSEState();

      await this.sendPrompt(prompt);

      // 等待并处理可能的验证码
      await this.page.waitForTimeout(2000);
      // 检测验证码：返回 true 表示遇到了验证码（已解决或超时），需要重发 prompt
      await this.page.waitForTimeout(2000);
      const hadCaptcha = await this.waitForCaptchaSolve();
      if (hadCaptcha === 'timeout') {
        return {
          success: false,
          elapsed: Date.now() - start,
          error: '验证码超时，请使用 --ui 模式手动完成验证后重试',
        };
      }
      if (hadCaptcha) {
        this.log.debug('验证码后重新发送 prompt...');
        await this.sendPrompt(prompt);
        await this.page.waitForTimeout(1000);
      }

      const existingSrcs = await this.getExistingImageSrcs();

      // 阶段 1: 等待 AI 回复开始出现（最多 15 秒）
      this.log.debug('等待 AI 回复...');
      await this.waitForAIResponse(15000);

      // 阶段 2: SSE + DOM 并行检测
      const elapsed = () => Date.now() - start;
      const remaining = () => Math.max(0, timeout - elapsed());

      const sseBudget = Math.min(remaining(), this.sseRateLimited ? 1000 : 15000);
      this.log.debug(`SSE wait budget: ${sseBudget}ms`);

      let detectResult: DetectedImage | null = null;
      let method: 'sse' | 'dom' = 'dom';

      const ssePromise = this.waitForSSEImages(sseBudget);
      const domPromise = this.waitForDOMImage(remaining(), existingSrcs);

      const raceResult = await Promise.race([
        ssePromise.then(imgs => ({ type: 'sse' as const, data: imgs })),
        domPromise.then(url => ({ type: 'dom' as const, data: url })),
      ]);

      if (raceResult.type === 'dom' && raceResult.data) {
        detectResult = { url: raceResult.data, quality: 'preview' };
        method = 'dom';
      } else if (raceResult.type === 'sse' && raceResult.data && raceResult.data.length > 0) {
        detectResult = raceResult.data[0];
        method = 'sse';
      }

      // SSE 先返回了但没有数据，继续等 DOM
      if (!detectResult && raceResult.type === 'sse') {
        this.log.debug('SSE 未捕获，继续 DOM 检测...');
        const domUrl = await domPromise;
        if (domUrl) {
          detectResult = { url: domUrl, quality: 'preview' };
          method = 'dom';
        }
      }

      // DOM 先返回了但没有数据，继续等 SSE
      if (!detectResult && raceResult.type === 'dom') {
        this.log.debug('DOM 未捕获，继续 SSE 检测...');
        const sseImgs = await ssePromise;
        if (sseImgs && sseImgs.length > 0) {
          detectResult = sseImgs[0];
          method = 'sse';
        }
      }

      if (!detectResult) {
        await this.saveDebugSnapshot('timeout');
        return {
          success: false,
          elapsed: elapsed(),
          error: '生图超时，未能获取图片',
        };
      }

      this.log.debug(
        `检测成功: quality=${detectResult.quality}, method=${method}, totalImages=${this.sseImages.length}`,
      );

      // 下载
      const normalizedUrl = this.normalizeImageUrl(detectResult.url);
      const ts = Date.now().toString(36);
      const outputPath =
        options.output ||
        path.resolve(process.cwd(), `generated-${ts}.png`);

      // 如果是 DOM 检测到的缩略图，先尝试点击打开大图预览获取更高清的 URL
      if (method === 'dom' && detectResult.quality === 'preview') {
        this.log.debug('尝试点击图片打开大图预览...');
        const previewUrl = await this.tryGetPreviewUrl();
        if (previewUrl) {
          this.log.debug(`获取到预览大图 URL: ${previewUrl.substring(0, 100)}...`);
          detectResult = { url: previewUrl, quality: 'preview-upgraded' };
        }
      }

      // 尝试 URL 升级（去水印）
      const candidates = this.upgradeUrl(detectResult.url);
      const dl = await this.downloadBestQuality(candidates, outputPath);

      const hasWatermark = detectResult.quality !== 'raw';

      return {
        success: dl.success,
        imageUrl: normalizedUrl,
        localPath: dl.path,
        elapsed: elapsed(),
        error: dl.error,
        method,
        imageQuality: detectResult.quality as GenerateResult['imageQuality'],
        hasWatermark,
      };
    } catch (error: any) {
      return {
        success: false,
        elapsed: Date.now() - start,
        error: error.message || String(error),
      };
    }
  }

  // ── Internal: DOM Image Detection ──────────────────────────────

  private waitForDOMImage(timeout: number, existingSrcs?: Set<string>): Promise<string | null> {
    if (!this.page) return Promise.resolve(null);

    return this.page.evaluate(
      (params: { ms: number; existing: string[] }) =>
        new Promise<string | null>((resolve) => {
          const existing = new Set<string>(params.existing);

          const immediate = scanAllImages(document.body, existing);
          if (immediate) {
            resolve(immediate);
            return;
          }

          const observer = new MutationObserver((mutations) => {
            for (const mutation of mutations) {
              for (const node of mutation.addedNodes) {
                const found = scanNode(node as HTMLElement, existing);
                if (found) {
                  observer.disconnect();
                  resolve(found);
                  return;
                }
              }
            }
          });

          observer.observe(document.body, { childList: true, subtree: true });

          setTimeout(() => {
            observer.disconnect();
            resolve(null);
          }, params.ms);

          function isTargetSrc(src: string): boolean {
            const isImageCdn = src.includes('flow-imagex-sign')
              || src.includes('image_pre_watermark')
              || src.includes('byteimg.com')
              || src.includes('imagex')
              || src.includes('tos-')
              || src.includes('bytedance')
              || src.includes('volcengine')
              || (src.includes('doubao.com') && src.includes('/image'));
            const isExclude = src.includes('image_thumb')
              || src.includes('image_avatar')
              || src.includes('user-avatar')
              || src.includes('doubao_avatar')
              || src.includes('/static/')
              || src.includes('tplv-a9rns2rl98-icon');
            return isImageCdn && !isExclude;
          }

          function isLargeImage(img: HTMLImageElement): boolean {
            const w = img.naturalWidth || img.width || 0;
            const h = img.naturalHeight || img.height || 0;
            if (w > 0 && h > 0 && (w < 200 || h < 200)) return false;
            return true;
          }

          function extractSrcs(img: HTMLImageElement): string[] {
            if (!isLargeImage(img)) return [];
            const result: string[] = [];
            if (img.src && isTargetSrc(img.src)) result.push(img.src);
            const dataSrc = img.getAttribute('data-src');
            if (dataSrc && isTargetSrc(dataSrc)) result.push(dataSrc);
            if (img.srcset) {
              img.srcset.split(',').forEach(entry => {
                const url = entry.trim().split(/\s+/)[0];
                if (url && isTargetSrc(url) && !existing.has(url)) {
                  result.push(url);
                }
              });
            }
            return result;
          }

          function scanNode(node: HTMLElement, existing: Set<string>): string | null {
            if (node.tagName === 'IMG') {
              for (const src of extractSrcs(node as HTMLImageElement)) {
                if (!existing.has(src)) return src;
              }
            }
            const imgs = node.querySelectorAll
              ? (node.querySelectorAll('img') as NodeListOf<HTMLImageElement>)
              : [];
            for (const img of imgs) {
              for (const src of extractSrcs(img)) {
                if (!existing.has(src)) return src;
              }
            }
            return null;
          }

          function scanAllImages(root: Element, existing: Set<string>): string | null {
            const imgs = root.querySelectorAll('img') as NodeListOf<HTMLImageElement>;
            for (const img of imgs) {
              for (const src of extractSrcs(img)) {
                if (!existing.has(src)) return src;
              }
            }
            return null;
          }
        }),
      { ms: timeout, existing: existingSrcs ? Array.from(existingSrcs) : [] },
    );
  }

  private async getExistingImageSrcs(): Promise<Set<string>> {
    if (!this.page) return new Set();
    return this.page.evaluate(() => {
      const srcs = new Set<string>();
      document.querySelectorAll('img').forEach(img => {
        if (img.src) srcs.add(img.src);
        if (img.srcset) {
          img.srcset.split(',').forEach(entry => {
            const url = entry.trim().split(/\s+/)[0];
            if (url) srcs.add(url);
          });
        }
      });
      return Array.from(srcs);
    }).then(arr => new Set(arr));
  }

  // ── Internal: URL Normalization & Upgrade ──────────────────────

  private normalizeImageUrl(rawUrl: string): string {
    if (!rawUrl) return rawUrl;
    if (rawUrl.startsWith('//')) return 'https:' + rawUrl;
    if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) return rawUrl;
    if (rawUrl.startsWith('/')) return 'https://www.doubao.com' + rawUrl;
    return rawUrl;
  }

  /**
   * 从带水印的缩略图 URL 生成多个高质量候选 URL
   */
  private upgradeImageUrl(url: string): string[] {
    const candidates: string[] = [url];
    if (!url.includes('tplv-')) return candidates;

    // 策略 1: 去掉 ~tplv-* 及之后所有后缀（拿原始图）
    const tildeIdx = url.indexOf('~tplv-');
    if (tildeIdx > 0) candidates.push(url.substring(0, tildeIdx));

    // 策略 2: 替换 downsize_watermark 为 image
    if (url.includes('downsize_watermark')) {
      const upgraded = url.replace(/~tplv-[\w-]+downsize_watermark[\w_-]*/, '~tplv-a9rns2rl98-image');
      if (upgraded !== url) candidates.push(upgraded);
    }

    // 策略 3: 去掉缩放参数保留 tplv 前缀
    const noResize = url.replace(/~tplv-[\w-]+downsize[\w_-]*/, '~tplv-a9rns2rl98');
    if (noResize !== url) candidates.push(noResize);

    return [...new Set(candidates)];
  }

  private upgradeUrl(url: string): string[] {
    return this.upgradeImageUrl(this.normalizeImageUrl(url));
  }

  // ── Internal: Preview & Best Quality Download ──────────────────

  /**
   * 点击生成的图片打开大图预览，提取更高清 URL
   */
  private async tryGetPreviewUrl(): Promise<string | null> {
    if (!this.page) return null;
    try {
      // 先检查是否已有非水印版本（可能有多张图）
      const directUrl = await this.page.evaluate(() => {
        const imgs = document.querySelectorAll('img');
        for (const img of imgs) {
          const src = img.src || img.getAttribute('data-src') || '';
          if (!src.includes('rc_gen_image')) continue;
          if (src.includes('image_thumb') || src.includes('avatar') || src.includes('static/')) continue;
          if (src.includes('downsize_watermark')) continue;
          return src;
        }
        return null;
      });

      if (directUrl) return directUrl;

      // 点击最后一张 rc_gen_image 图片打开预览
      const clicked = await this.page.evaluate(() => {
        const imgs = document.querySelectorAll('img');
        let target: HTMLImageElement | null = null;
        for (const img of imgs) {
          const src = img.src || '';
          if (src.includes('rc_gen_image') && !src.includes('avatar') && !src.includes('static/')) {
            target = img;
          }
        }
        if (target) {
          (target as HTMLElement).click();
          return true;
        }
        return false;
      });

      if (!clicked) return null;

      await this.page.waitForTimeout(1500);

      const modalUrl = await this.page.evaluate(() => {
        const selectors = [
          '[class*="preview"] img', '[class*="modal"] img',
          '[class*="overlay"] img', '[class*="lightbox"] img',
          '[class*="viewer"] img', '[class*="gallery"] img',
          '[class*="dialog"] img', '[class*="enlarged"] img',
        ];
        for (const sel of selectors) {
          const img = document.querySelector(sel) as HTMLImageElement | null;
          if (img && img.src && img.src.includes('rc_gen_image')) return img.src;
        }
        // 兜底：页面上最大的 rc_gen_image 图片
        const allImgs = document.querySelectorAll('img');
        let maxImg: HTMLImageElement | null = null;
        let maxSize = 0;
        for (const img of allImgs) {
          const w = img.naturalWidth || 0;
          const h = img.naturalHeight || 0;
          const size = w * h;
          if (size > maxSize && (img.src || '').includes('rc_gen_image')) {
            maxSize = size;
            maxImg = img;
          }
        }
        return maxImg?.src || null;
      });

      await this.page.keyboard.press('Escape').catch(() => {});
      await this.page.waitForTimeout(500);

      return modalUrl;
    } catch (error: any) {
      this.log.debug(`tryGetPreviewUrl error: ${error.message}`);
      return null;
    }
  }

  /**
   * 尝试多个候选 URL，下载最大文件
   */
  private async downloadBestQuality(candidates: string[], outputPath: string): Promise<DownloadResult> {
    if (candidates.length <= 1) {
      return this.downloadImage(candidates[0], outputPath);
    }

    let bestResult: DownloadResult = { success: false, error: '所有候选 URL 均失败' };
    let bestSize = 0;

    for (const url of candidates) {
      this.log.debug(`尝试下载候选: ${url.substring(0, 100)}...`);
      const tmpPath = outputPath + '.tmp';
      const result = await this.downloadImage(url, tmpPath);

      if (result.success && result.size && result.size > bestSize) {
        bestSize = result.size;
        bestResult = { success: true, path: outputPath, size: result.size };
        try {
          fs.renameSync(tmpPath, outputPath);
        } catch {
          try { fs.copyFileSync(tmpPath, outputPath); } catch {}
        }
        this.log.debug(`候选成功: ${result.size} bytes`);
      } else {
        try { fs.unlinkSync(tmpPath); } catch {}
      }
    }

    return bestResult;
  }

  // ── Internal: Captcha Detection ────────────────────────────────

  // 返回 false=无验证码, true=验证码已解决, 'timeout'=验证码超时
  private async waitForCaptchaSolve(timeout: number = 120000): Promise<boolean | 'timeout'> {
    if (!this.page) return false;
    try {
      const captchaIframe = this.page.locator('iframe[src*="verifycenter"]').first();
      const captchaVisible = await captchaIframe.isVisible().catch(() => false);
      if (!captchaVisible) {
        const captchaModal = this.page.locator('[class*="captcha"], [class*="verify"]').first();
        const modalVisible = await captchaModal.isVisible().catch(() => false);
        if (!modalVisible) return false;
      }

      this.log.info('⚠️ 检测到验证码，请手动完成验证...');

      // 桌面通知 + 外部回调
      this.notifyCaptcha();
      const startTime = Date.now();
      while (Date.now() - startTime < timeout) {
        await this.page.waitForTimeout(2000);
        const stillVisible = await captchaIframe.isVisible().catch(() => false);
        const modalStillVisible = await this.page.locator('[class*="captcha"], [class*="verify"]').first().isVisible().catch(() => false);
        if (!stillVisible && !modalStillVisible) {
          this.log.info('✅ 验证码已解决');
          await this.page.waitForTimeout(1000);
          return true;
        }
      }
      this.log.error('验证码超时未解决');
      return 'timeout';
    } catch (error: any) {
      this.log.debug(`waitForCaptchaSolve error: ${error.message}`);
      return false;
    }
  }

  private notifyCaptcha(): void {
    // 回调通知（给上层处理）
    this.onCaptchaCallback?.();
    // 标记输出，供调用方识别并通知用户
    this.log.info('__CAPTCHA_DETECTED__');
  }

  // ── Internal: Login ────────────────────────────────────────────

  private async ensureLogin(headless: boolean): Promise<void> {
    if (!this.page) return;

    const hasTextarea = await this.page
      .locator('textarea')
      .first()
      .isVisible()
      .catch(() => false);

    if (hasTextarea) {
      this.log.debug('init: login detected (textarea visible)');
      return;
    }

    const url = this.page.url();
    const loginVisible = await this.page
      .locator('text="登录"')
      .first()
      .isVisible()
      .catch(() => false);
    const isLoginPage = url.includes('login') || loginVisible;

    if (!isLoginPage) {
      try {
        await this.page.waitForSelector('textarea', { timeout: 15000 });
        this.log.debug('init: login detected after wait');
        return;
      } catch {
        // 继续
      }
    }

    if (headless) {
      throw new Error('LOGIN_REQUIRED');
    }

    this.log.info('请在弹出的浏览器中完成登录...');
    await this.page.waitForSelector('textarea', { timeout: 0 });
    this.log.info('登录成功');
  }

  private async waitForAIResponse(timeout: number): Promise<void> {
    if (!this.page) return;
    try {
      await this.page.waitForFunction(
        (ms: number) => new Promise<boolean>((resolve) => {
          const check = () => {
            const loading = document.querySelector('[class*="loading"]');
            const aiMsg = document.querySelector('[class*="message"][class*="bot"], [class*="message"][class*="assistant"], [data-role="assistant"]');
            const textarea = document.querySelector('textarea');
            const isDisabled = textarea?.hasAttribute('disabled');
            return loading || aiMsg || isDisabled;
          };
          if (check()) { resolve(true); return; }
          const observer = new MutationObserver(() => {
            if (check()) { observer.disconnect(); resolve(true); }
          });
          observer.observe(document.body, { childList: true, subtree: true });
          setTimeout(() => { observer.disconnect(); resolve(false); }, ms);
        }),
        timeout,
        { timeout: timeout + 5000 },
      );
      this.log.debug('AI 回复已开始');
    } catch {
      this.log.debug('AI 回复检测超时，继续...');
    }
  }

  // ── Internal: Send Prompt ──────────────────────────────────────

  private async sendPrompt(prompt: string): Promise<void> {
    if (!this.page) return;

    const input = this.page.locator('textarea').first();
    await input.waitFor({ state: 'visible', timeout: 10000 });
    await input.click();
    await this.page.waitForTimeout(500);

    const fullPrompt = `帮我生成图片：${prompt}`;
    await this.page.keyboard.type(fullPrompt, { delay: 30 });
    await this.page.waitForTimeout(300);

    const value = await input.inputValue();
    this.log.debug(`textarea value after type: "${value.substring(0, 80)}"`);
    if (!value.includes('生成图片')) {
      this.log.debug('type 未生效，尝试 fill...');
      await input.fill('');
      await input.fill(fullPrompt);
    }

    await this.page.waitForTimeout(300);
    await input.press('Enter');
    this.log.debug(`prompt sent: ${prompt.substring(0, 60)}...`);

    await this.page.waitForTimeout(1000);
    const afterSend = await input.inputValue().catch(() => '');
    if (afterSend.length > 0) {
      this.log.debug(`textarea still has content after send, retrying...`);
      await input.press('Enter');
      await this.page.waitForTimeout(500);
    }
  }

  // ── Internal: Download ─────────────────────────────────────────

  private async downloadImage(url: string, destPath: string): Promise<DownloadResult> {
    this.log.debug(`downloading: ${url.substring(0, 80)}...`);
    try {
      const dir = path.dirname(destPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

      if (!this.page || !this.context) {
        return { success: false, error: 'browser not initialized' };
      }

      const apiCtx = this.context.request;
      const response = await apiCtx.get(url, { timeout: 30000 });

      if (!response.ok()) {
        this.log.debug(`download failed: HTTP ${response.status()}`);
        return this.downloadViaPageFetch(url, destPath);
      }

      const buffer = await response.body();
      if (buffer.length < 100) {
        this.log.debug(`downloaded payload too small (${buffer.length}B)`);
        return this.downloadViaPageFetch(url, destPath);
      }

      fs.writeFileSync(destPath, buffer);
      this.log.info(`图片已保存: ${destPath} (${formatBytes(buffer.length)})`);
      return { success: true, path: destPath, size: buffer.length };
    } catch (error: any) {
      this.log.debug(`APIRequestContext download failed: ${error.message}`);
      return this.downloadViaPageFetch(url, destPath);
    }
  }

  private async downloadViaPageFetch(url: string, destPath: string): Promise<DownloadResult> {
    this.log.debug('fallback: downloading via page.evaluate fetch');
    try {
      if (!this.page) return { success: false, error: 'browser not initialized' };

      const dataUrl = await this.page.evaluate(async (imgUrl: string) => {
        try {
          const resp = await fetch(imgUrl);
          if (!resp.ok) return null;
          const blob = await resp.blob();
          return new Promise<string | null>((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as string);
            reader.onerror = () => resolve(null);
            reader.readAsDataURL(blob);
          });
        } catch { return null; }
      }, url);

      if (!dataUrl || !dataUrl.startsWith('data:')) {
        return { success: false, error: 'fetch download failed' };
      }

      const commaIdx = dataUrl.indexOf(',');
      if (commaIdx === -1 || commaIdx === dataUrl.length - 1) {
        return { success: false, error: 'invalid data URL format' };
      }
      const base64 = dataUrl.substring(commaIdx + 1);
      if (!base64) return { success: false, error: 'empty image data' };
      const buffer = Buffer.from(base64, 'base64');
      if (buffer.length < 100) return { success: false, error: 'downloaded payload too small' };

      const dir = path.dirname(destPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

      fs.writeFileSync(destPath, buffer);
      this.log.info(`图片已保存: ${destPath} (${formatBytes(buffer.length)})`);
      return { success: true, path: destPath, size: buffer.length };
    } catch (error: any) {
      return { success: false, error: error.message };
    }
  }

  // ── Internal: Debug ────────────────────────────────────────────

  private async saveDebugSnapshot(label: string): Promise<void> {
    if (!this.page) return;
    const debugDir = path.join(os.tmpdir(), 'doubao-web-debug');
    if (!fs.existsSync(debugDir)) fs.mkdirSync(debugDir, { recursive: true });
    try {
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      await this.page.screenshot({ path: path.join(debugDir, `${label}-${ts}.png`), fullPage: true });
      const html = await this.page.content();
      fs.writeFileSync(path.join(debugDir, `${label}-${ts}.html`), html);
      const info = `label=${label} time=${ts} sseImages=${this.sseImages.length}\n`;
      fs.appendFileSync(path.join(debugDir, 'debug.log'), info);
      this.log.debug(`debug snapshot saved to ${debugDir}/${label}-${ts}.*`);
    } catch { /* 忽略 */ }
  }
}

// ─── Helpers ─────────────────────────────────────────────────────

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}