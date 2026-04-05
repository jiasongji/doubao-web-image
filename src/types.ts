export interface GenerateOptions {
  prompt: string;
  quality?: 'preview' | 'original' | 'raw';
  ratio?: string;
  style?: string;
  output?: string;
  timeout?: number;
  proxy?: string;
  ui?: boolean;
  debug?: boolean;
}

export interface GenerateResult {
  success: boolean;
  imageUrl?: string;
  localPath?: string;
  elapsed: number;
  error?: string;
  method?: 'sse' | 'dom';
  imageQuality?: 'raw' | 'original' | 'pre_watermark' | 'preview';
  hasWatermark?: boolean;
}

export interface StylePreset {
  name: string;
  aliases: string[];
  suffix: string;
}

export interface DownloadResult {
  success: boolean;
  path?: string;
  size?: number;
  error?: string;
}

/**
 * 图片质量等级，用于去水印优先级排序
 * raw > original > pre_watermark > preview
 */
export const IMAGE_QUALITY_RANK: Record<string, number> = {
  raw: 0,
  original: 1,
  pre_watermark: 2,
  preview: 3,
};
