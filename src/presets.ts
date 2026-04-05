import { StylePreset } from './types';

const STYLE_PRESETS: StylePreset[] = [
  { name: 'anime', aliases: ['动漫', '二次元', 'anime', '二次'], suffix: '，动漫风格' },
  { name: 'realistic', aliases: ['写实', '真实', '照片', 'realistic', 'photo', '摄影'], suffix: '，写实摄影风格' },
  { name: 'watercolor', aliases: ['水彩', 'watercolor'], suffix: '，水彩画风格' },
  { name: 'oil-painting', aliases: ['油画', 'oil', 'oilpainting'], suffix: '，油画风格' },
  { name: 'pixel-art', aliases: ['像素', 'pixel', '8bit', '8-bit', '像素风'], suffix: '，像素艺术风格' },
  { name: '3d', aliases: ['3d', '立体', '渲染', 'render', 'cg'], suffix: '，3D渲染风格' },
  { name: 'cyberpunk', aliases: ['赛博朋克', 'cyberpunk', '赛博'], suffix: '，赛博朋克风格' },
  { name: 'chinese-ink', aliases: ['水墨', '国画', 'ink', '水墨画'], suffix: '，中国水墨画风格' },
  { name: 'comic', aliases: ['漫画', 'comic', '美漫'], suffix: '，漫画风格' },
  { name: 'minimalist', aliases: ['极简', '简约', 'minimalist', 'flat'], suffix: '，极简主义风格' },
  { name: 'illustration', aliases: ['插画', 'illustration', '手绘'], suffix: '，插画风格' },
  { name: 'gouache', aliases: ['水粉', 'gouache', '粉画'], suffix: '，水粉画风格' },
  { name: 'sketch', aliases: ['素描', 'sketch', '铅笔画', '线稿'], suffix: '，素描风格' },
  { name: 'ukiyoe', aliases: ['浮世绘', 'ukiyoe', '日本画'], suffix: '，浮世绘风格' },
  { name: 'pop-art', aliases: ['波普', 'pop', 'popart', '波普艺术'], suffix: '，波普艺术风格' },
];

const RATIO_MAP: Record<string, string> = {
  '1:1': '1:1',
  '2:3': '2:3',
  '3:4': '3:4',
  '4:3': '4:3',
  '9:16': '9:16',
  '16:9': '16:9',
  // 常用别名
  'square': '1:1',
  '头像': '1:1',
  'avatar': '1:1',
  'portrait': '9:16',
  '竖屏': '9:16',
  '手机': '9:16',
  'phone': '9:16',
  'wallpaper': '16:9',
  'landscape': '16:9',
  '横屏': '16:9',
  '桌面': '16:9',
  'desktop': '16:9',
  '文章': '4:3',
  'article': '4:3',
  '社交': '3:4',
  'social': '3:4',
};

export function resolveStyle(input: string | undefined): string | undefined {
  if (!input) return undefined;
  const lower = input.toLowerCase().trim();
  const preset = STYLE_PRESETS.find(
    p => p.name === lower || p.aliases.includes(lower)
  );
  return preset ? preset.suffix : `，${input}风格`;
}

export function resolveRatio(input: string | undefined): string | undefined {
  if (!input) return undefined;
  const lower = input.toLowerCase().trim();
  return RATIO_MAP[lower] || lower;
}

export function buildPrompt(raw: string, style?: string, ratio?: string): string {
  let prompt = raw.trim();
  if (style) prompt += style;
  if (ratio) prompt += `，图片比例 ${ratio}`;
  return prompt;
}

export function listStyles(): string[] {
  return STYLE_PRESETS.map(p => {
    const cnAlias = p.aliases.find(a => /[\u4e00-\u9fff]/.test(a));
    const enNames = [...new Set([p.name, ...p.aliases.filter(a => !/[\u4e00-\u9fff]/.test(a))])];
    const label = cnAlias ? `${cnAlias} (${enNames.join(', ')})` : p.name;
    return label;
  });
}

export function listRatios(): string[] {
  // 只返回标准比例，排除别名
  const canonical = ['1:1', '2:3', '3:4', '4:3', '9:16', '16:9'];
  return canonical;
}
