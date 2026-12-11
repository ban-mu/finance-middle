/**
 * instPoster 海报接口
 *  POST /api/poster/generate      旧格式：{ type, data, format }
 *  POST /api/poster/renderPoster  新格式：{ bizType, bizId, detail, pdfFlag }
 *  返回：图片二进制流（Content-Type: image/png 或 application/pdf）
 *
 *  返回二进制而不是 base64，避免并发下 base64 字符串过长 / 图片残缺。
 */
const express = require('express');
const router = express.Router();
const posterService = require('../services/poster/posterService');
const posterQueue = require('../services/poster/posterQueue');
const browserManager = require('../services/poster/BrowserManager');
const logger = require('../utils/logger');

async function renderPoster(req, res, next) {
  const body = req.body || {};
  const type = body.type ?? body.bizType;
  const detail = body.detail && typeof body.detail === 'object' ? body.detail : {};
  const data = body.data && typeof body.data === 'object' ? body.data : detail;

  if (!type) {
    return res.status(400).json({ code: 400, msg: 'type 或 bizType 必填' });
  }

  const format = body.format === 'pdf' || ['1', 1, true].includes(body.pdfFlag) ? 'pdf' : 'png';

  try {
    // 入队：并发控制 + 超时熔断
    const result = await posterQueue.add(() =>
      posterService.generate({ ...body, type, data, format })
    );

    res.setHeader('Content-Type', result.contentType);
    res.setHeader('Content-Length', result.buffer.length);
    res.setHeader('Content-Disposition', `inline; filename="poster-${type}-${Date.now()}.${format}"`);
    res.setHeader('Cache-Control', 'no-store');
    if (result.extras.qrcodeSize) {
      res.setHeader('X-Qrcode-Size', String(result.extras.qrcodeSize));
    }
    return res.end(result.buffer);
  } catch (err) {
    logger.error('poster generate error', { type, bizId: body.bizId, msg: err.message, stack: err.stack });
    if (err.code === 'BAD_TYPE') return res.status(400).json({ code: 400, msg: err.message });
    next(err);
  }
}

router.post('/generate', renderPoster);
router.post('/renderPoster', renderPoster);

// 健康检查：检查 puppeteer 是否可用
router.get('/health', async (req, res) => {
  try {
    const browser = await browserManager.launch();
    const version = await browser.version();
    res.json({
      code: 0,
      msg: 'ok',
      resultData: {
        browser: version,
        queueSize: posterQueue.size,
        pending: posterQueue.pending
      }
    });
  } catch (e) {
    res.status(500).json({ code: 500, msg: e.message });
  }
});

module.exports = router;
