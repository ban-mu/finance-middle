/**
 * screenshotService
 *  - 基于 BrowserManager 创建隔离的 BrowserContext + Page
 *  - 加载 HTML，等待字体、图片、指定选择器就绪
 *  - 截图 PNG / PDF，并提取二维码区域尺寸
 *  - 默认 2 倍采样后压缩回设计稿尺寸，兼顾清晰度与体积
 */
const browserManager = require('./BrowserManager');
const config = require('../../config');
const logger = require('../../utils/logger');
const sharp = require('sharp');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 外链图片追加 WebP 参数；图床不支持时会回退原图，不影响截图
 */
function rewriteWebp(html, enabled) {
  if (!enabled) return html;
  return html.replace(/<img\b[^>]*src=["'](https?:\/\/[^"']+)["'][^>]*>/gi, (tag, src) => {
    if (/[?&]f=webp/.test(src)) return tag;
    const separator = src.includes('?') ? '&' : '?';
    return tag.replace(src, `${src}${separator}f=webp`);
  });
}

/**
 * 等待页面内所有 img 加载完成；加载失败也放行，避免单图阻塞整张海报
 */
async function waitForImages(page, timeoutMs) {
  const waitAll = page.evaluate(() => Promise.all(
    Array.from(document.images).map((img) => {
      if (img.complete) return Promise.resolve();
      return new Promise((resolve) => {
        img.addEventListener('load', resolve, { once: true });
        img.addEventListener('error', resolve, { once: true });
      });
    })
  )).catch(() => undefined);
  await Promise.race([waitAll, delay(timeoutMs)]);
}

async function waitForFonts(page, timeoutMs) {
  const waitReady = page.evaluate(() => document.fonts && document.fonts.ready).catch(() => undefined);
  await Promise.race([waitReady, delay(timeoutMs)]);
}

const screenshotService = {
  /**
   * 截图
   * @param {Object} opts
   * @param {string} opts.html             完整 HTML 字符串
   * @param {number} opts.width            设计稿宽（CSS px）
   * @param {number} opts.height           设计稿高（CSS px）
   * @param {('png'|'pdf')} opts.format
   * @param {string} [opts.waitForSelector] 额外等待的选择器
   * @param {boolean} [opts.chartReady]     是否等待 ECharts 就绪标记
   * @param {boolean} [opts.webp]           外链图片是否追加 WebP 参数
   * @returns {Promise<{buffer: Buffer, extras: Object}>}
   */
  async takeScreenshot(opts) {
    const {
      html,
      width = 750,
      height = 1334,
      format = 'png',
      waitForSelector,
      chartReady = false,
      webp = true
    } = opts;
    const page = await browserManager.newPage();

    try {
      await page.setViewport({ width, height, deviceScaleFactor: 2 });

      await page.setContent(rewriteWebp(html, webp), {
        waitUntil: 'networkidle0',
        timeout: config.puppeteer.shotTimeoutMs
      });

      // 字体、图片、可选选择器：任何一项等待超时都不应该让整张海报失败
      await waitForFonts(page, config.poster.imageTimeoutMs);
      await waitForImages(page, config.poster.imageTimeoutMs);

      const hasContainer = await page.$('.container');
      if (hasContainer) {
        await page.waitForSelector('.container', { timeout: config.poster.imageTimeoutMs }).catch(() => undefined);
      }
      if (chartReady) {
        await page.waitForSelector('[data-chart-ready="true"]', { timeout: config.poster.chartTimeoutMs }).catch(() => {
          logger.warn('poster chart not ready before timeout');
        });
      }
      if (waitForSelector) {
        await page.waitForSelector(waitForSelector, { timeout: config.poster.waitSelectorTimeoutMs }).catch(() => {
          logger.warn('poster selector not found', { selector: waitForSelector });
        });
      }

      // 二维码区域尺寸：供业务方按区域二次贴码或校验
      const extras = await page.evaluate(() => {
        const element = document.querySelector('.qrcode-container');
        if (!element) return {};
        const rect = element.getBoundingClientRect();
        return {
          qrcodeSize: Math.round(rect.width),
          qrcode: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
        };
      });

      let buffer;
      if (format === 'pdf') {
        buffer = await page.pdf({
          width: `${width}px`,
          height: `${height}px`,
          printBackground: true,
          pageRanges: '1'
        });
      } else {
        buffer = await page.screenshot({
          type: 'png',
          clip: { x: 0, y: 0, width, height },
          captureBeyondViewport: false,
          omitBackground: false
        });
        // 2 倍采样后压回设计稿尺寸：清晰度足够，体积约为原图 1/4
        buffer = await sharp(buffer)
          .resize(width, height, { fit: 'fill' })
          .png({ quality: 80, compressionLevel: 9 })
          .toBuffer();
      }

      logger.info('screenshot done', {
        format,
        width,
        height,
        bytes: buffer.length,
        qrcodeSize: extras.qrcodeSize
      });
      return { buffer, extras };
    } finally {
      await browserManager.closePage(page);
    }
  }
};

module.exports = screenshotService;
