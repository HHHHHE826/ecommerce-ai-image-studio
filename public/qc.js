'use strict';

// ---------------------------------------------------------------------------
// 本地图片质检 — 纯 Canvas 像素分析，零依赖、零 token、不发任何网络请求
// 只检测能用像素客观判断的项：白底、贴边/裁切、产品占比、分辨率、比例。
// 文字/logo/商标等语义项无法本地可靠判断，明确交给用户人工核对。
// ---------------------------------------------------------------------------

const QC = (() => {
  const WHITE_MIN = 250;      // 纯白判定：RGB 各通道 >= 250
  const CONTENT_MIN = 235;    // 内容判定：任一通道 < 235 视为非背景（产品/阴影）
  const EDGE_BAND = 0.02;     // 边缘采样带占短边比例
  const WORK_SIZE = 320;      // 缩小到 320px 做分析，够准且快

  // 按平台档案判定。meta: { key, version, ratio, size, qc, expectRatio }
  // qc: { white, whiteStrict, fill, crop, ratio, minPx, recPx }（来自 platforms[id].qc）
  function check(img, meta = {}) {
    const W = img.naturalWidth || img.width;
    const H = img.naturalHeight || img.height;
    const isMain = meta.key === 'main';
    const q = Object.assign({ white: true, whiteStrict: true, fill: 85, crop: true, ratio: '1:1', minPx: 1000, recPx: 1600 }, meta.qc || {});
    const checks = [];

    // 分辨率（按平台下限/推荐）
    const minSide = Math.min(W, H);
    if (minSide >= q.recPx) {
      checks.push(row('size', '分辨率', 'pass', `${W}×${H}，达到推荐 ${q.recPx}px`));
    } else if (minSide >= q.minPx) {
      checks.push(row('size', '分辨率', 'warn', `${W}×${H}，够用（≥${q.minPx}px），未达推荐 ${q.recPx}px`, '重新生成时选更大的尺寸'));
    } else {
      checks.push(row('size', '分辨率', 'fail', `${W}×${H}，低于平台下限 ${q.minPx}px`, '换用支持更大尺寸的模型或尺寸参数'));
    }

    // 比例（按版本/平台期望；无严格比例的平台只提示不判失败）
    const wantLabel = meta.expectRatio || (isMain ? q.ratio : meta.ratio) || '1:1';
    const want = parseRatio(wantLabel);
    const actual = W / H;
    const ratioStrict = q.crop !== false;
    if (want && Math.abs(actual - want) <= 0.04) {
      checks.push(row('ratio', '画面比例', 'pass', `${actual.toFixed(2)}:1，符合 ${wantLabel}`));
    } else if (want) {
      checks.push(row('ratio', '画面比例', ratioStrict ? 'fail' : 'warn', `实际 ${actual.toFixed(2)}:1，期望 ${wantLabel}`, '重新生成时选对版本尺寸'));
    }

    // 主图像素检测：白底/贴边/占比。
    // 这些检测假设白底（用"非白=产品"找边界），只对要求白底的平台可靠；
    // 非白底平台（抖音纯色/SHEIN生活场景/eBay/Etsy）无法用像素可靠判断产品边界，交人工核对。
    if (isMain && q.white !== false) {
      let data;
      try {
        data = sample(img, W, H);
      } catch (e) {
        checks.push(row('pixel', '像素分析', 'skip', '图片跨域，浏览器无法读取像素，跳过本地检测'));
        return finish(checks);
      }
      const { pixels, w, h } = data;

      // 白底（仅要求白底的平台）
      if (q.white !== false) {
        const whiteRatio = edgeWhiteRatio(pixels, w, h);
        const passAt = q.whiteStrict ? 0.97 : 0.9;
        const warnAt = q.whiteStrict ? 0.9 : 0.75;
        if (whiteRatio >= passAt) {
          checks.push(row('white', '纯白背景', 'pass', `边缘 ${(whiteRatio * 100).toFixed(0)}% 为纯白`));
        } else if (whiteRatio >= warnAt) {
          checks.push(row('white', '纯白背景', 'warn', `边缘 ${(whiteRatio * 100).toFixed(0)}% 纯白，可能有轻微渐变/阴影`, '把背景换成纯白 RGB 255,255,255'));
        } else {
          checks.push(row('white', '纯白背景', 'fail', `边缘仅 ${(whiteRatio * 100).toFixed(0)}% 纯白，背景不达标`, '把背景换成纯白 RGB 255,255,255，去掉道具和阴影'));
        }
      }

      // 内容边界框 → 贴边 + 占比
      const box = contentBox(pixels, w, h);
      if (!box) {
        if (q.white !== false) checks.push(row('content', '产品识别', 'warn', '没找到明显的非白主体，产品可能也是白色或画面几乎全白', '确认产品清晰可见、与背景有区分'));
      } else {
        const margin = Math.min(box.x0, box.y0, w - 1 - box.x1, h - 1 - box.y1) / Math.min(w, h);
        const fill = (box.y1 - box.y0 + 1) / h; // 线性高度占比

        if (q.crop !== false) {
          if (margin < 0.02) {
            checks.push(row('crop', '完整不裁切', 'fail', `主体距边缘仅 ${(margin * 100).toFixed(1)}%，可能贴边或被裁切`, '让产品完整显示，四周留白，不要贴边或裁切'));
          } else {
            checks.push(row('crop', '完整不裁切', 'pass', `四周留白 ${(margin * 100).toFixed(1)}%，完整显示`));
          }
        }

        if (q.fill > 0) {
          const target = q.fill / 100;
          if (fill >= target && fill <= 0.97) {
            checks.push(row('cover', '产品占比', 'pass', `高度占画面 ${(fill * 100).toFixed(0)}%，符合 ≥${q.fill}%`));
          } else if (fill < target) {
            checks.push(row('cover', '产品占比', 'warn', `产品高度仅占 ${(fill * 100).toFixed(0)}%，建议 ≥${q.fill}%`, `把产品放大一点，让它占画面高度的 ${q.fill}% 以上`));
          } else {
            checks.push(row('cover', '产品占比', 'warn', `产品高度占 ${(fill * 100).toFixed(0)}%，几乎贴满`, '把产品缩小一点，留出更多白边'));
          }
        }
      }
    } else if (isMain) {
      checks.push(row('manual', '背景/占比', 'skip', '该平台不要求白底，产品占比与裁切无法用像素可靠判断，请人工核对'));
    }

    return finish(checks);
  }

  function parseRatio(r) {
    if (!r) return null;
    const parts = String(r).split(':');
    if (parts.length === 2) { const a = +parts[0], b = +parts[1]; if (a > 0 && b > 0) return a / b; }
    const n = +r;
    return n > 0 ? n : null;
  }

  function row(key, label, status, detail, fix = '') {
    return { key, label, status, detail, fix };
  }

  function finish(checks) {
    const fail = checks.filter((c) => c.status === 'fail').length;
    const warn = checks.filter((c) => c.status === 'warn').length;
    const status = fail ? 'fail' : warn ? 'warn' : 'pass';
    return { status, checks, fail, warn };
  }

  // 缩小图片并取出像素
  function sample(img, W, H) {
    const scale = Math.min(1, WORK_SIZE / Math.max(W, H));
    const w = Math.max(1, Math.round(W * scale));
    const h = Math.max(1, Math.round(H * scale));
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    return { pixels: ctx.getImageData(0, 0, w, h).data, w, h };
  }

  // 四边采样带中接近纯白的比例
  function edgeWhiteRatio(pixels, w, h) {
    const band = Math.max(1, Math.round(Math.min(w, h) * EDGE_BAND));
    let white = 0, total = 0;
    for (let y = 0; y < h; y++) {
      for (let b = 0; b < band; b++) {
        white += isWhite(pixels, b, y, w, h) ? 1 : 0;
        white += isWhite(pixels, w - 1 - b, y, w, h) ? 1 : 0;
        total += 2;
      }
    }
    for (let x = 0; x < w; x++) {
      for (let b = 0; b < band; b++) {
        white += isWhite(pixels, x, b, w, h) ? 1 : 0;
        white += isWhite(pixels, x, h - 1 - b, w, h) ? 1 : 0;
        total += 2;
      }
    }
    return total ? white / total : 0;
  }

  function isWhite(pixels, x, y, w, h) {
    const i = (y * w + x) * 4;
    return pixels[i] >= WHITE_MIN && pixels[i + 1] >= WHITE_MIN && pixels[i + 2] >= WHITE_MIN;
  }

  // 找非背景内容的边界框（忽略边缘一圈，避免边角噪点干扰）
  function contentBox(pixels, w, h) {
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
        if (r < CONTENT_MIN || g < CONTENT_MIN || b < CONTENT_MIN) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
    }
    return x1 < 0 ? null : { x0, y0, x1, y1 };
  }

  return { check };
})();
