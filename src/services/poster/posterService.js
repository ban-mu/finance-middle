/**
 * posterService
 *  - 归一化请求（type/bizType、data/detail、format/pdfFlag）
 *  - Nunjucks 渲染模板 + qrcode 生成二维码
 *  - 直播海报从背景图提取主色，生成浅色到深色的配色数组
 *  - 交给 screenshotService 截图，输出 PNG / PDF
 */
const nunjucks = require('nunjucks');
const QRCode = require('qrcode');
const { getColor } = require('colorthief');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const config = require('../../config');
const logger = require('../../utils/logger');
const screenshotService = require('./screenshotService');

// 配置 Nunjucks：从 app/assets/njk/inst/ 读取模板
const njkEnv = nunjucks.configure(path.join(config.paths.njk, 'inst'), {
  autoescape: false,
  watch: false,
  noCache: true
});

// 模板里可用的自定义过滤器
njkEnv.addFilter('filterPhoto', (value, fallback = '') => {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  return /^(https?:|data:|\/|\.)/i.test(value.trim()) ? value : fallback;
});

njkEnv.addFilter('filterCharCount', (value) => {
  const text = String(value ?? '');
  let count = 0;
  for (const char of text) {
    if (/\s/.test(char)) continue;
    count += /[\u4e00-\u9fa5]/.test(char) ? 1 : 0.5;
  }
  return Number.isInteger(count) ? count : count.toFixed(1);
});

njkEnv.addFilter('filterDate', (value, format = 'YYYY-MM-DD') => {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (num) => String(num).padStart(2, '0');
  const map = {
    YYYY: date.getFullYear(),
    MM: pad(date.getMonth() + 1),
    DD: pad(date.getDate()),
    HH: pad(date.getHours()),
    mm: pad(date.getMinutes()),
    ss: pad(date.getSeconds())
  };
  return format.replace(/YYYY|MM|DD|HH|mm|ss/g, (token) => map[token]);
});

/**
 * 支持的海报类型 -> 模板文件名
 */
const TEMPLATE_MAP = {
  banner: 'banner.njk',
  cover: 'cover.njk',
  live: 'live.njk',
  strategy: 'strategy.njk',
  video: 'video.njk',
  charts: 'charts.njk'
};

// 业务方常用数字 bizType 到内部类型的兼容映射
const BIZ_TYPE_ALIAS = {
  21: 'live',
  22: 'cover',
  23: 'strategy',
  24: 'live',
  25: 'live',
  26: 'charts',
  27: 'video',
  28: 'banner',
  99: 'cover'
};

// 各类型默认尺寸（设计稿）
const DEFAULT_SIZE = {
  banner: { width: 750, height: 350 },
  cover: { width: 750, height: 1000 },
  live: { width: 750, height: 1334 },
  strategy: { width: 750, height: 1200 },
  video: { width: 750, height: 1000 },
  charts: { width: 750, height: 1000 }
};

// 视频海报 7 套主题色，对应 detail.backgroundPicNum
const VIDEO_THEMES = [
  '#FF6B6B', '#4CA1AF', '#6C5CE7', '#F39C12',
  '#00B894', '#E84393', '#2D3436'
];

function normalizeType(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return '';
  if (TEMPLATE_MAP[raw]) return raw;
  return BIZ_TYPE_ALIAS[raw] || raw;
}

function resolveTemplate(type, detail) {
  if (detail.template) {
    const name = path.basename(String(detail.template)).replace(/\.njk$/i, '');
    if (TEMPLATE_MAP[name]) return TEMPLATE_MAP[name];
    logger.warn('poster template ignored', { template: detail.template });
  }
  const template = TEMPLATE_MAP[type];
  if (!template) {
    const error = new Error(`unsupported poster type: ${type}`);
    error.code = 'BAD_TYPE';
    throw error;
  }
  return template;
}

function toHex(rgb) {
  return `#${rgb.map((value) => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0')).join('')}`;
}

function mix(rgb, target, ratio) {
  return rgb.map((value, index) => value + (target[index] - value) * ratio);
}

function buildColorList(rgb) {
  const light = mix(rgb, [255, 255, 255], 0.88);
  const lighter = mix(rgb, [255, 255, 255], 0.94);
  const accent = mix(rgb, [0, 0, 0], 0.18);
  return {
    primaryColor: toHex(rgb),
    colorList: [toHex(light), toHex(lighter), toHex(rgb), toHex(accent)]
  };
}

/**
 * 从图片地址或本地路径提取主色；失败返回 null，由调用方回退默认色
 */
async function extractPrimary(source) {
  if (!source) return null;
  try {
    if (/^https?:/i.test(source)) {
      const response = await axios.get(source, {
        responseType: 'arraybuffer',
        timeout: config.poster.imageTimeoutMs,
        maxContentLength: 8 * 1024 * 1024
      });
      return await getColor(Buffer.from(response.data));
    }
    if (fs.existsSync(source)) return await getColor(source);
  } catch (error) {
    logger.warn('poster color extract failed', { msg: error.message });
  }
  return null;
}

/**
 * 生成二维码 DataURL
 *  - 直播海报二维码更大，扫码距离更远
 *  - 纠错级别 W，降低印刷/缩放导致的识别失败
 */
async function genQrDataUrl(text, type) {
  if (!text) return '';
  return QRCode.toDataURL(String(text), {
    margin: 0,
    width: type === 'live' ? 222 : 140,
    errorCorrectionLevel: 'W'
  });
}

/**
 * 生成海报
 * @param {Object} params
 * @param {string|number} [params.type]      内部类型或数字 bizType
 * @param {string|number} [params.bizType]   兼容业务方的数字类型
 * @param {string} [params.bizId]            业务 ID，仅用于日志
 * @param {Object} [params.data]             业务数据（旧格式）
 * @param {Object} [params.detail]           业务数据（新格式）
 * @param {('png'|'pdf')} [params.format]
 * @param {string|number|boolean} [params.pdfFlag]
 * @returns {Promise<{buffer: Buffer, extras: Object, contentType: string}>}
 */
async function generate(params = {}) {
  const type = normalizeType(params.type ?? params.bizType);
  const detail = params.detail && typeof params.detail === 'object' ? params.detail : {};
  const data = params.data && typeof params.data === 'object' ? params.data : {};
  const payload = { ...data, ...detail };
  const templateFile = resolveTemplate(type, payload);
  // type 可能被 detail.template 覆盖，尺寸按实际模板反查
  const sizeType = TEMPLATE_MAP[type] === templateFile
    ? type
    : Object.keys(TEMPLATE_MAP).find((key) => TEMPLATE_MAP[key] === templateFile) || type;

  const size = {
    width: Number(payload.width) || DEFAULT_SIZE[sizeType].width,
    height: Number(payload.height) || DEFAULT_SIZE[sizeType].height
  };

  // 二维码：兼容 qrcodeString / qrText / link
  const qrText = payload.qrcodeString || payload.qrText || payload.link || '';
  const qrDataUrl = await genQrDataUrl(qrText, sizeType);

  // 直播海报支持从背景图自动取色；其他类型使用传入主色
  let primaryColor = payload.primaryColor;
  let colorList = Array.isArray(payload.colorList) ? payload.colorList : [];
  if (type === 'live' && !primaryColor) {
    const rgb = await extractPrimary(payload.backgroundPic || payload.coverPic);
    if (rgb) {
      const theme = buildColorList(rgb);
      primaryColor = theme.primaryColor;
      colorList = theme.colorList;
    }
  }
  if (type === 'video' && !primaryColor) {
    const index = Number(payload.backgroundPicNum) - 1;
    primaryColor = VIDEO_THEMES[index] || VIDEO_THEMES[0];
  }
  primaryColor = primaryColor || '#FF6B6B';

  const html = njkEnv.render(templateFile, {
    ...payload,
    detail: payload,
    qrDataUrl,
    primaryColor,
    colorList,
    generatedAt: new Date().toLocaleString('zh-CN', { hour12: false })
  });

  const format = params.format === 'pdf' || ['1', 1, true].includes(params.pdfFlag) ? 'pdf' : 'png';
  const shot = await screenshotService.takeScreenshot({
    html,
    width: size.width,
    height: size.height,
    format,
    waitForSelector: payload.waitForSelector,
    chartReady: Boolean(payload.chartReady),
    webp: payload.webp !== false
  });

  logger.info('poster generated', {
    type,
    bizId: params.bizId,
    format,
    width: size.width,
    height: size.height,
    bytes: shot.buffer.length,
    qrcodeSize: shot.extras.qrcodeSize
  });

  return {
    buffer: shot.buffer,
    extras: shot.extras,
    contentType: format === 'pdf' ? 'application/pdf' : 'image/png'
  };
}

module.exports = { generate, normalizeType, TEMPLATE_MAP };
