'use strict';

/**
 * Amazon Image Studio - local zero-dependency server
 * 只做三件事：托管前端、代理 AI 接口、保存项目产物。
 * 不上传任何数据到第三方，除了用户自己配置的 AI 接口。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const CONFIG_DIR = path.join(ROOT, 'config');
const CONFIG_FILE = path.join(CONFIG_DIR, 'settings.json');
const EXAMPLE_FILE = path.join(CONFIG_DIR, 'settings.example.json');
const PROJECTS_DIR = path.join(ROOT, 'projects');
const OUTPUT_DIR = path.join(ROOT, 'output');
const PROMPTS_FILE = path.join(ROOT, 'prompts.json');
const RULES_FILE = path.join(CONFIG_DIR, 'rules.json');

const PORT = Number(process.env.PORT || 4321);

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function ensureDirs() {
  [CONFIG_DIR, PROJECTS_DIR, OUTPUT_DIR].forEach((d) => {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  });
  if (!fs.existsSync(CONFIG_FILE) && fs.existsSync(EXAMPLE_FILE)) {
    fs.copyFileSync(EXAMPLE_FILE, CONFIG_FILE);
  }
}

function readJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function writeJSON(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8');
}

function send(res, code, body, type) {
  const headers = { 'Content-Type': type || 'application/json; charset=utf-8' };
  headers['Cache-Control'] = 'no-store';
  res.writeHead(code, headers);
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    const limit = limitBytes || 30 * 1024 * 1024;
    req.on('data', (c) => {
      total += c.length;
      if (total > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error('请求不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function uid(prefix) {
  return (prefix || 'id') + '-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
}

function safeName(name) {
  return String(name || '').replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_').slice(0, 80) || 'untitled';
}

// 下载文件名后缀：按版本 id 映射成可读的比例标签，兼顾旧 pc/mobile
function versionSuffix(version) {
  const map = {
    sq: '1X1', v45: '4X5', v34: '3X4', w169: '16X9',
    pc: '1X1', mobile: '4X5',
  };
  return map[version] || String(version || 'IMG').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function projectPath(id) {
  return path.join(PROJECTS_DIR, safeName(id) + '.json');
}

function listProjects() {
  if (!fs.existsSync(PROJECTS_DIR)) return [];
  return fs.readdirSync(PROJECTS_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const p = readJSON(path.join(PROJECTS_DIR, f), null);
      if (!p) return null;
      return {
        id: p.id,
        name: p.name,
        updatedAt: p.updatedAt,
        imageCount: (p.images || []).length,
        hasMaster: !!(p.master && p.master.file),
      };
    })
    .filter(Boolean)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

// ---------------------------------------------------------------------------
// ZIP writer (stored, no compression) - enough for image bundles
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeZip(files) {
  const local = [];
  const central = [];
  let offset = 0;
  const enc = new TextEncoder();
  for (const f of files) {
    const nameBuf = enc.encode(f.name);
    const data = f.data;
    const crc = crc32(data);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    local.push(localHeader, Buffer.from(nameBuf), data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    central.push(centralHeader, Buffer.from(nameBuf));
    offset += localHeader.length + nameBuf.length + data.length;
  }
  const centralSize = central.reduce((s, b) => s + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

// ---------------------------------------------------------------------------
// tiny multipart encoder for OpenAI /images/edits
// ---------------------------------------------------------------------------

function buildMultipart(fields, files) {
  const boundary = '----WB' + crypto.randomBytes(12).toString('hex');
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) continue;
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`, 'utf8'
    ));
  }
  for (const f of files) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${f.field}"; filename="${f.filename}"\r\n` +
      `Content-Type: ${f.contentType}\r\n\r\n`, 'utf8'
    ));
    parts.push(f.data);
    parts.push(Buffer.from('\r\n', 'utf8'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 120000);
  try {
    const resp = await fetch(url, { ...options, signal: controller.signal });
    const text = await resp.text();
    let data;
    try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
    if (!resp.ok) {
      const msg = data && (data.error?.message || data.message) || text.slice(0, 300);
      throw new Error(`AI 接口返回 ${resp.status}: ${msg}`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// context engineering: 组装最小、高信号的提示词
// 原则：结构化分节 / 只注入填了的内容 / 用户本次输入置后 / 不重复已说的事实
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 可编辑规范（右侧工作台）：默认来自 prompts.json，用户副本存 config/rules.json
// ---------------------------------------------------------------------------

// 取平台配置；未知 id 回退默认平台，再回退亚马逊兜底
function getPlatform(prompts, id) {
  const platforms = prompts.platforms || {};
  const key = platforms[id] ? id : (prompts.defaultPlatform || 'amazon');
  return platforms[key] || platforms.amazon || { name: '亚马逊', group: '跨境', main: '', negative: '', sub: '', versions: [], qc: {}, video: {}, rules: { groups: [], foot: '' } };
}

function platformIdOf(project, prompts) {
  return (project && project.platform) || (prompts && prompts.defaultPlatform) || 'amazon';
}

// 平台出厂默认规范
function defaultRules(platformId) {
  const prompts = readJSON(PROMPTS_FILE, {});
  const pl = getPlatform(prompts, platformId);
  const r = pl.rules || {};
  const fallback = prompts.defaultRules || {};
  return {
    injectIntoPrompt: !!fallback.injectIntoPrompt,
    groups: Array.isArray(r.groups) ? r.groups : (fallback.groups || []),
    foot: r.foot || fallback.foot || '',
    platform: platformId || prompts.defaultPlatform || 'amazon',
  };
}

// 用户副本按平台存：rules.json = { injectIntoPrompt, byPlatform: { id: {groups, foot} } }
// 兼容旧的扁平格式（顶层 groups）→ 视为亚马逊的自定义
function loadRules(platformId) {
  const prompts = readJSON(PROMPTS_FILE, {});
  const pid = platformId || prompts.defaultPlatform || 'amazon';
  const defaults = defaultRules(pid);
  const saved = readJSON(RULES_FILE, null);
  if (!saved) return defaults;
  const inject = saved.injectIntoPrompt === undefined ? defaults.injectIntoPrompt : !!saved.injectIntoPrompt;
  // 旧格式兼容
  if (Array.isArray(saved.groups) && !saved.byPlatform) {
    if (pid !== 'amazon') return { ...defaults, injectIntoPrompt: inject };
    return { injectIntoPrompt: inject, groups: saved.groups, foot: saved.foot === undefined ? defaults.foot : saved.foot, customized: true, platform: pid };
  }
  const override = (saved.byPlatform || {})[pid];
  if (!override || !Array.isArray(override.groups)) return { ...defaults, injectIntoPrompt: inject };
  return {
    injectIntoPrompt: inject,
    groups: override.groups,
    foot: override.foot === undefined ? defaults.foot : override.foot,
    customized: true,
    platform: pid,
  };
}

// 把规范拼成注入提示词的约束块（只在开关打开且有内容时生成）
// platformName 来自平台配置，用于让模型知道这是哪个平台的规范，避免出现"抖音规范被说成亚马逊"
function buildRulesBlock(rules, platformName) {
  if (!rules?.injectIntoPrompt) return '';
  const lines = [];
  for (const g of rules.groups || []) {
    const title = String(g.title || '').trim();
    const items = (g.items || []).map((s) => String(s).trim()).filter(Boolean);
    if (!items.length) continue;
    lines.push(`[${title || 'Rule'}]`);
    items.forEach((s) => lines.push('- ' + s));
  }
  if (!lines.length) return '';
  const label = platformName ? String(platformName).replace(/[\r\n]/g, ' ').slice(0, 40) : '平台';
  return `\n${label} compliance rules for this product (high priority):\n` + lines.join('\n');
}

function buildContextBlock(project, prompts) {
  const ctx = project?.context || {};
  const fields = prompts.contextFields || [];
  const tpl = prompts.contextTemplate || {};
  const lines = [];

  for (const f of fields) {
    const raw = ctx[f.key];
    if (raw === undefined || raw === null) continue;
    const value = String(raw).trim();
    if (!value) continue; // 只注入填了的内容：空字段不占 token
    lines.push(String(tpl.lineFormat || '{label}: {value}')
      .replaceAll('{label}', f.label)
      .replaceAll('{value}', value));
  }

  if (!lines.length) return ''; // 全部为空 → 与旧版提示词完全一致，保证不填也能用

  const parts = [
    tpl.blockStart || '<product_context>',
    ...lines,
    tpl.blockEnd || '</product_context>',
  ];
  if (tpl.instruction) parts.push(tpl.instruction);
  return '\n' + parts.join('\n');
}

// 按 promptStructure.order 组装：base → rules → context → extra（extra 置后，attention anchoring）
// rulesBlock 为可选规范硬约束块，仅在规范工作台开关打开时生成
function assemblePrompt(base, contextBlock, extra, prompts, rulesBlock) {
  let out = String(base || '');
  if (rulesBlock) out += rulesBlock;
  if (contextBlock) out += contextBlock;
  if (extra && String(extra).trim()) {
    const fmt = prompts?.contextTemplate?.extraFormat || 'Additional user direction (highest priority): {extra}';
    out += '\n' + fmt.replaceAll('{extra}', String(extra).trim());
  }
  return out;
}

// ---------------------------------------------------------------------------
// AI adapters
// ---------------------------------------------------------------------------

function extractImages(data) {
  const out = [];
  if (Array.isArray(data?.data)) {
    for (const item of data.data) {
      if (item?.b64_json) out.push({ kind: 'b64', value: item.b64_json });
      else if (item?.url) out.push({ kind: 'url', value: item.url });
    }
  }
  if (!out.length && Array.isArray(data?.images)) {
    for (const item of data.images) {
      if (typeof item === 'string') out.push({ kind: item.startsWith('http') ? 'url' : 'b64', value: item });
      else if (item?.b64_json) out.push({ kind: 'b64', value: item.b64_json });
      else if (item?.url) out.push({ kind: 'url', value: item.url });
    }
  }
  if (!out.length && typeof data?.image === 'string') {
    out.push({ kind: data.image.startsWith('http') ? 'url' : 'b64', value: data.image });
  }
  if (!out.length && typeof data?.b64_json === 'string') out.push({ kind: 'b64', value: data.b64_json });
  return out;
}

async function downloadImage(url) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error('下载生成图片失败: HTTP ' + resp.status);
  return Buffer.from(await resp.arrayBuffer());
}

async function callImageAPI({ prompt, images, settings, size }) {
  const cfg = settings.image || {};
  const baseURL = (cfg.baseURL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const apiKey = cfg.apiKey || '';
  const model = cfg.model || 'gpt-image-1';
  const headers = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  let data;
  if (images && images.length && cfg.mode !== 'generate') {
    const fields = { model, prompt, size: size || cfg.size || '1024x1024', n: '1' };
    const files = images.map((buf, i) => ({
      field: 'image[]',
      filename: `reference-${i + 1}.png`,
      contentType: 'image/png',
      data: buf,
    }));
    const mp = buildMultipart(fields, files);
    data = await fetchWithTimeout(`${baseURL}/images/edits`, {
      method: 'POST',
      headers: { ...headers, ...{ 'Content-Type': mp.contentType } },
      body: mp.body,
    }, cfg.timeoutMs || 240000);
  } else {
    const body = {
      model,
      prompt,
      n: 1,
      size: size || cfg.size || '1024x1024',
    };
    // gpt-image-1 只返回 b64_json，不支持 response_format；dall-e-3 等需要显式声明
    if (!/gpt-image/i.test(model)) body.response_format = 'b64_json';
    data = await fetchWithTimeout(`${baseURL}/images/generations`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, cfg.timeoutMs || 240000);
  }

  const found = extractImages(data);
  if (!found.length) throw new Error('AI 接口没有返回图片，请检查模型是否支持图像生成/编辑');
  const buffers = [];
  for (const item of found) {
    buffers.push(item.kind === 'b64' ? Buffer.from(item.value, 'base64') : await downloadImage(item.value));
  }
  return buffers;
}

async function callVideoAPI({ prompt, image, settings, presetName }) {
  const cfg = settings.video || {};
  const baseURL = (cfg.baseURL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const apiKey = cfg.apiKey || '';
  const headers = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  headers['Content-Type'] = 'application/json';

  const payload = {
    model: cfg.model || 'sora-2',
    prompt,
    seconds: cfg.seconds || 15,
    size: cfg.size || '1280x720',
  };
  if (image) payload.image = image.toString('base64');

  let job = await fetchWithTimeout(`${baseURL}/videos`, {
    method: 'POST', headers, body: JSON.stringify(payload),
  }, 120000);

  // 兼容直接返回视频URL的实现
  const direct = job?.video?.url || job?.url || job?.output?.url;
  if (direct) return { directUrl: direct };

  const jobId = job?.id || job?.task_id || job?.data?.id || job?.data?.task_id;
  if (!jobId) throw new Error('视频接口没有返回任务ID，请检查服务商是否兼容 Sora 风格接口');

  const deadline = Date.now() + (cfg.timeoutMs || 900000);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5000));
    let status;
    try {
      status = await fetchWithTimeout(`${baseURL}/videos/${jobId}`, { method: 'GET', headers }, 60000);
    } catch (e) {
      continue;
    }
    const state = String(status?.status || status?.data?.status || '').toLowerCase();
    if (state === 'completed' || state === 'succeeded' || state === 'success') {
      const videoUrl = status?.video?.url || status?.url || status?.output?.url ||
        status?.data?.video_url || status?.data?.url;
      if (videoUrl) return { directUrl: videoUrl };
      const b64 = status?.video?.b64_json || status?.data?.b64_json;
      if (b64) return { buffer: Buffer.from(b64, 'base64') };
      throw new Error('视频已完成但未返回下载地址');
    }
    if (state === 'failed' || state === 'cancelled' || state === 'error') {
      throw new Error('视频生成失败: ' + (status?.error?.message || status?.message || state));
    }
  }
  throw new Error('视频生成超时，请稍后在服务商后台查看任务');
}

// ---------------------------------------------------------------------------
// tasks
// ---------------------------------------------------------------------------

const tasks = new Map();

function updateTask(id, patch) {
  const t = tasks.get(id);
  if (!t) return;
  Object.assign(t, patch, { updatedAt: Date.now() });
}

async function runGenerationTask(taskId, payload) {
  const settings = readJSON(CONFIG_FILE, readJSON(EXAMPLE_FILE, {}));
  const project = readJSON(projectPath(payload.projectId), null);
  if (!project) throw new Error('项目不存在');

  const prompts = readJSON(PROMPTS_FILE, {});
  // 主图风格、负面清单、规范必须来自同一个平台，避免请求平台与项目平台不一致时串台
  const platformId = payload.platform || platformIdOf(project, prompts);
  const platform = getPlatform(prompts, platformId);
  const guard = prompts.identityGuard || '';
  const negative = platform.negative || prompts.globalNegative || '';
  // 上下文只在填了时才生成，空项目提示词与旧版一致
  const contextBlock = buildContextBlock(project, prompts);
  // 规范硬约束：仅当工作台开关打开时注入（默认关闭，省 token）
  const rulesBlock = buildRulesBlock(loadRules(platformId), platform.name);
  const units = payload.units || [];
  const results = [];
  let done = 0;

  for (const unit of units) {
    if (tasks.get(taskId)?.cancelled) break;
    updateTask(taskId, {
      status: 'running',
      progress: Math.round((done / units.length) * 100),
      current: unit.name || unit.key,
    });
    const tpl = prompts.templates?.[unit.key] || {};
    const base = String(tpl.prompt || unit.prompt || '')
      .replaceAll('{platformMain}', platform.main || '')
      .replaceAll('{platformSub}', platform.sub || '')
      .replaceAll('{identityGuard}', guard)
      .replaceAll('{globalNegative}', negative);
    // 用户本次输入（站点风格 + 版本构图 + 辅助提示词）统一置后
    const extraParts = [unit.extra, unit.instruction, unit.hint].filter(Boolean).join(' ');
    const prompt = assemblePrompt(base, contextBlock, extraParts, prompts, rulesBlock);

    // 省token：默认只带主图，不带全部历史图
    const contextImages = [];
    if (unit.useMaster !== false && project.master?.file) {
      const p = path.join(OUTPUT_DIR, project.master.file);
      if (fs.existsSync(p)) contextImages.push(fs.readFileSync(p));
    }
    if (!contextImages.length && project.source?.file) {
      const p = path.join(OUTPUT_DIR, project.source.file);
      if (fs.existsSync(p)) contextImages.push(fs.readFileSync(p));
    }

    try {
      const buffers = await callImageAPI({
        prompt,
        images: contextImages,
        settings,
        size: unit.size || tpl.size,
      });
      const file = uid('img') + '.png';
      fs.writeFileSync(path.join(OUTPUT_DIR, file), buffers[0]);
      results.push({
        id: uid('asset'),
        key: unit.key,
        platform: platformId,
        version: unit.version || platform.defaultVersion || 'sq',
        name: unit.name || tpl.name || unit.key,
        variantCode: tpl.variantCode || 'PT',
        file,
        prompt,
        size: unit.size || tpl.size || '1024x1024',
        ratio: unit.ratio || '1:1',
        createdAt: Date.now(),
        versions: [{ file, instruction: unit.instruction || '', createdAt: Date.now() }],
      });
    } catch (e) {
      results.push({
        id: uid('asset'), key: unit.key, name: unit.name || tpl.name || unit.key,
        error: e.message, createdAt: Date.now(),
      });
    }
    done++;
    updateTask(taskId, { progress: Math.round((done / units.length) * 100), results: results.slice() });
  }

  const fresh = readJSON(projectPath(payload.projectId), null);
  if (fresh) {
    fresh.images = [...(fresh.images || []), ...results.filter((r) => !r.error)];
    fresh.updatedAt = new Date().toISOString();
    writeJSON(projectPath(payload.projectId), fresh);
  }
  updateTask(taskId, {
    status: 'done', progress: 100, results,
    finishedAt: Date.now(),
  });
}

async function runRevisionTask(taskId, payload) {
  const settings = readJSON(CONFIG_FILE, readJSON(EXAMPLE_FILE, {}));
  const prompts = readJSON(PROMPTS_FILE, {});
  const project = readJSON(projectPath(payload.projectId), null);
  if (!project) throw new Error('项目不存在');

  const target = (project.images || []).find((i) => i.id === payload.assetId);
  if (!target) throw new Error('找不到要修改的图片');

  const currentFile = payload.versionFile || target.file;
  const currentPath = path.join(OUTPUT_DIR, currentFile);
  if (!fs.existsSync(currentPath)) throw new Error('原图文件丢失');

  const instruction = String(payload.instruction || '').trim();
  if (!instruction) throw new Error('请填写修改指令');

  // 省token核心：只发一张当前图 + 一句指令，不发整套历史
  // 项目上下文作为高信号事实一并带上（只带填了的字段），用户指令置后
  const contextBlock = buildContextBlock(project, prompts);
  const prompt = assemblePrompt(
    prompts.revisionSystem || '',
    contextBlock,
    `User instruction: ${instruction}`,
    prompts
  );

  updateTask(taskId, { status: 'running', progress: 30, current: '正在按你的指令修改' });
  try {
    const buffers = await callImageAPI({
      prompt,
      images: [fs.readFileSync(currentPath)],
      settings,
      size: payload.size || target.size || '1024x1024',
    });
    const file = uid('rev') + '.png';
    fs.writeFileSync(path.join(OUTPUT_DIR, file), buffers[0]);
    const version = { file, instruction, createdAt: Date.now() };
    const fresh = readJSON(projectPath(payload.projectId), null);
    const idx = (fresh.images || []).findIndex((i) => i.id === payload.assetId);
    if (idx >= 0) {
      fresh.images[idx].versions = fresh.images[idx].versions || [];
      fresh.images[idx].versions.push(version);
      fresh.images[idx].file = file;
      fresh.images[idx].updatedAt = new Date().toISOString();
      fresh.updatedAt = new Date().toISOString();
      writeJSON(projectPath(payload.projectId), fresh);
    }
    updateTask(taskId, { status: 'done', progress: 100, results: [{ file, version }], finishedAt: Date.now() });
  } catch (e) {
    updateTask(taskId, { status: 'error', error: e.message, finishedAt: Date.now() });
  }
}

async function runVideoTask(taskId, payload) {
  const settings = readJSON(CONFIG_FILE, readJSON(EXAMPLE_FILE, {}));
  const prompts = readJSON(PROMPTS_FILE, {});
  const project = readJSON(projectPath(payload.projectId), null);
  if (!project) throw new Error('项目不存在');
  const preset = prompts.videoPresets?.[payload.preset] || {};
  const platformId = payload.platform || platformIdOf(project, prompts);
  const platform = getPlatform(prompts, platformId);
  const contextBlock = buildContextBlock(project, prompts);
  const rulesBlock = buildRulesBlock(loadRules(platformId), platform.name);
  // 平台视频规格作为约束（比例/时长/格式），帮助模型出合规视频
  const v = platform.video || {};
  const videoSpec = v.ratios ? `Target platform: ${platform.name}. Aspect ratio ${v.ratios.join(' or ')}, duration ${v.duration || '15-60s'}, ${v.note || ''}` : '';
  const extra = [videoSpec, payload.instruction].filter(Boolean).join(' ');
  const prompt = assemblePrompt(
    preset.prompt || payload.prompt || '',
    contextBlock,
    extra,
    prompts,
    rulesBlock
  );

  let imageBuf = null;
  if (payload.assetFile) {
    const p = path.join(OUTPUT_DIR, payload.assetFile);
    if (fs.existsSync(p)) imageBuf = fs.readFileSync(p);
  }
  updateTask(taskId, { status: 'running', progress: 20, current: '视频生成中（可能需要几分钟）' });
  try {
    const result = await callVideoAPI({ prompt, image: imageBuf, settings, presetName: payload.preset });
    let file;
    if (result.buffer) {
      file = uid('video') + '.mp4';
      fs.writeFileSync(path.join(OUTPUT_DIR, file), result.buffer);
    } else {
      file = { url: result.directUrl };
    }
    // 持久化到项目，刷新页面/换会话后视频记录不丢失
    const fresh = readJSON(projectPath(payload.projectId), null);
    if (fresh) {
      fresh.videos = fresh.videos || [];
      fresh.videos.push({
        id: uid('videoAsset'), file, preset: payload.preset, platform: platformId,
        assetFile: payload.assetFile || null, createdAt: Date.now(),
      });
      fresh.updatedAt = new Date().toISOString();
      writeJSON(projectPath(payload.projectId), fresh);
    }
    updateTask(taskId, { status: 'done', progress: 100, results: [{ file, preset: payload.preset }], finishedAt: Date.now() });
  } catch (e) {
    updateTask(taskId, { status: 'error', error: e.message, finishedAt: Date.now() });
  }
}

// ---------------------------------------------------------------------------
// static files
// ---------------------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.mp4': 'video/mp4',
  '.webp': 'image/webp',
};

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  if (rel.startsWith('/output/')) {
    const file = path.join(OUTPUT_DIR, path.basename(rel));
    if (!fs.existsSync(file)) return send(res, 404, { error: 'not found' });
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    return fs.createReadStream(file).pipe(res);
  }
  const file = path.join(PUBLIC, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC)) return send(res, 403, { error: 'forbidden' });
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, { error: 'not found' });
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(file).pipe(res);
}

// ---------------------------------------------------------------------------
// router
// ---------------------------------------------------------------------------

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  if (req.method === 'GET' && !p.startsWith('/api/')) return serveStatic(req, res, p);

  if (req.method === 'GET' && p === '/api/health') {
    return send(res, 200, { ok: true, time: Date.now() });
  }

  if (req.method === 'GET' && p === '/api/config') {
    const cfg = readJSON(CONFIG_FILE, readJSON(EXAMPLE_FILE, {}));
    const safe = JSON.parse(JSON.stringify(cfg));
    if (safe.image) safe.image.apiKey = safe.image.apiKey ? '********' : '';
    if (safe.video) safe.video.apiKey = safe.video.apiKey ? '********' : '';
    return send(res, 200, { config: safe, prompts: readJSON(PROMPTS_FILE, {}) });
  }

  if (req.method === 'POST' && p === '/api/config') {
    const body = await readBody(req);
    if (!body.config) return send(res, 400, { error: '缺少 config' });
    const prev = readJSON(CONFIG_FILE, readJSON(EXAMPLE_FILE, {}));
    const next = JSON.parse(JSON.stringify(prev));
    for (const section of ['image', 'video', 'ui']) {
      if (!body.config[section]) continue;
      for (const [k, v] of Object.entries(body.config[section])) {
        if (k === 'apiKey' && String(v).includes('*')) continue; // 保留原 key
        next[section][k] = v;
      }
    }
    writeJSON(CONFIG_FILE, next);
    return send(res, 200, { ok: true });
  }

  // 可编辑规范：按平台读取（含出厂默认，供工作台对比/恢复）
  if (req.method === 'GET' && p === '/api/rules') {
    const pid = url.searchParams.get('platform') || readJSON(PROMPTS_FILE, {}).defaultPlatform || 'amazon';
    return send(res, 200, { rules: loadRules(pid), defaults: defaultRules(pid), platform: pid });
  }

  // 保存用户规范副本（按平台）
  if (req.method === 'POST' && p === '/api/rules') {
    const body = await readBody(req);
    if (!body || !Array.isArray(body.groups)) return send(res, 400, { error: '规范格式不正确' });
    const prompts = readJSON(PROMPTS_FILE, {});
    const pid = body.platform || prompts.defaultPlatform || 'amazon';
    const prev = readJSON(RULES_FILE, {}) || {};
    const byPlatform = prev.byPlatform || {};
    // 兼容旧扁平格式：先迁移到 amazon
    if (Array.isArray(prev.groups) && !prev.byPlatform) byPlatform.amazon = { groups: prev.groups, foot: prev.foot };
    byPlatform[pid] = {
      groups: body.groups.slice(0, 20).map((g) => ({
        id: String(g.id || '').slice(0, 40),
        title: String(g.title || '').slice(0, 40),
        dot: ['ok', 'blue', 'purple'].includes(g.dot) ? g.dot : 'blue',
        items: (Array.isArray(g.items) ? g.items : []).slice(0, 30).map((s) => String(s).slice(0, 200)),
      })),
      foot: String(body.foot || '').slice(0, 300),
    };
    const clean = {
      injectIntoPrompt: body.injectIntoPrompt === undefined ? !!prev.injectIntoPrompt : !!body.injectIntoPrompt,
      byPlatform,
      updatedAt: new Date().toISOString(),
    };
    writeJSON(RULES_FILE, clean);
    return send(res, 200, { rules: loadRules(pid) });
  }

  // 恢复当前平台出厂默认（只删该平台的自定义，保留其他平台与开关）
  if (req.method === 'POST' && p === '/api/rules/reset') {
    const body = await readBody(req).catch(() => ({}));
    const prompts = readJSON(PROMPTS_FILE, {});
    const pid = (body && body.platform) || url.searchParams.get('platform') || prompts.defaultPlatform || 'amazon';
    const prev = readJSON(RULES_FILE, null);
    if (prev && prev.byPlatform && prev.byPlatform[pid]) {
      delete prev.byPlatform[pid];
      if (!Object.keys(prev.byPlatform).length) { try { fs.unlinkSync(RULES_FILE); } catch (e) {} }
      else writeJSON(RULES_FILE, prev);
    } else if (prev && Array.isArray(prev.groups) && pid === 'amazon') {
      try { fs.unlinkSync(RULES_FILE); } catch (e) {}
    }
    return send(res, 200, { rules: defaultRules(pid) });
  }

  // 设置项目平台
  if (req.method === 'POST' && p === '/api/platform') {
    const body = await readBody(req);
    const project = readJSON(projectPath(body.projectId), null);
    if (!project) return send(res, 404, { error: '项目不存在' });
    const prompts = readJSON(PROMPTS_FILE, {});
    const pid = prompts.platforms?.[body.platform] ? body.platform : (prompts.defaultPlatform || 'amazon');
    project.platform = pid;
    project.updatedAt = new Date().toISOString();
    writeJSON(projectPath(body.projectId), project);
    return send(res, 200, { platform: pid });
  }

  if (req.method === 'GET' && p === '/api/projects') {
    return send(res, 200, { projects: listProjects() });
  }

  if (req.method === 'POST' && p === '/api/projects') {
    const body = await readBody(req);
    const id = uid('proj');
    const prompts = readJSON(PROMPTS_FILE, {});
    const project = {
      id,
      name: String(body.name || '未命名产品').slice(0, 60),
      platform: prompts.platforms?.[body.platform] ? body.platform : (prompts.defaultPlatform || 'amazon'),
      source: null,
      master: null,
      context: {},
      images: [],
      videos: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    writeJSON(projectPath(id), project);
    return send(res, 200, { project });
  }

  if (req.method === 'GET' && p.startsWith('/api/project/')) {
    const id = p.split('/').pop();
    const project = readJSON(projectPath(id), null);
    if (!project) return send(res, 404, { error: '项目不存在' });
    if (project.context === undefined) project.context = {}; // 兼容旧项目
    if (!project.platform) project.platform = readJSON(PROMPTS_FILE, {}).defaultPlatform || 'amazon';
    return send(res, 200, { project });
  }

  // 保存项目上下文（可选，用户可填可不填）
  if (req.method === 'POST' && p === '/api/context') {
    const body = await readBody(req);
    const project = readJSON(projectPath(body.projectId), null);
    if (!project) return send(res, 404, { error: '项目不存在' });
    const allowed = (readJSON(PROMPTS_FILE, {}).contextFields || []).map((f) => f.key);
    const ctx = {};
    for (const k of allowed) {
      const v = body.context?.[k];
      if (v !== undefined && v !== null) ctx[k] = String(v).slice(0, 300);
    }
    project.context = ctx;
    project.updatedAt = new Date().toISOString();
    writeJSON(projectPath(body.projectId), project);
    return send(res, 200, { context: ctx });
  }

  // 预览实际会发给 AI 的提示词（不调用接口，方便用户确认）
  if (req.method === 'POST' && p === '/api/preview-prompt') {
    const body = await readBody(req);
    const prompts = readJSON(PROMPTS_FILE, {});
    const project = readJSON(projectPath(body.projectId), null) || { context: body.context || {} };
    const platformId = body.platform || platformIdOf(project, prompts);
    const platform = getPlatform(prompts, platformId);
    const tpl = prompts.templates?.[body.key] || {};
    const base = String(tpl.prompt || '')
      .replaceAll('{platformMain}', platform.main || '')
      .replaceAll('{platformSub}', platform.sub || '')
      .replaceAll('{identityGuard}', prompts.identityGuard || '')
      .replaceAll('{globalNegative}', platform.negative || prompts.globalNegative || '');
    const contextBlock = buildContextBlock(project, prompts);
    const rulesBlock = buildRulesBlock(loadRules(platformId), platform.name);
    const extra = [body.extra, body.hint].filter(Boolean).join(' ');
    const prompt = assemblePrompt(base, contextBlock, extra, prompts, rulesBlock);
    return send(res, 200, { prompt, estimatedChars: prompt.length, platform: platform.name });
  }

  if (req.method === 'POST' && p === '/api/upload') {
    const body = await readBody(req);
    const project = readJSON(projectPath(body.projectId), null);
    if (!project) return send(res, 404, { error: '项目不存在' });
    const dataUrl = String(body.dataUrl || '');
    const m = dataUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/s);
    if (!m) return send(res, 400, { error: '图片格式不正确' });
    const buf = Buffer.from(m[2], 'base64');
    const ext = m[1].includes('png') ? 'png' : 'jpg';
    const file = uid('src') + '.' + ext;
    fs.writeFileSync(path.join(OUTPUT_DIR, file), buf);
    project.source = { file, mime: m[1], width: body.width, height: body.height, uploadedAt: Date.now() };
    project.updatedAt = new Date().toISOString();
    writeJSON(projectPath(body.projectId), project);
    return send(res, 200, { source: project.source });
  }

  if (req.method === 'POST' && p === '/api/master') {
    const body = await readBody(req);
    const project = readJSON(projectPath(body.projectId), null);
    if (!project) return send(res, 404, { error: '项目不存在' });
    const asset = (project.images || []).find((i) => i.id === body.assetId);
    if (!asset) return send(res, 404, { error: '图片不存在' });
    // 用户在弹窗里查看的可能不是最新版本：设主图要用他当前选中的那个版本文件
    const versions = asset.versions || [];
    const chosen = versions.find((v) => v.file === body.versionFile) ? body.versionFile : asset.file;
    project.master = {
      file: chosen, assetId: asset.id,
      version: (project.master?.version || 0) + 1,
      assetVersion: chosen === asset.file ? (versions.length || 1) : (versions.findIndex((v) => v.file === chosen) + 1),
    };
    project.updatedAt = new Date().toISOString();
    writeJSON(projectPath(body.projectId), project);
    return send(res, 200, { master: project.master });
  }

  if (req.method === 'POST' && p === '/api/generate') {
    const body = await readBody(req);
    if (!body.projectId || !Array.isArray(body.units) || !body.units.length) {
      return send(res, 400, { error: '参数不完整' });
    }
    const id = uid('task');
    tasks.set(id, { id, status: 'queued', progress: 0, results: [], createdAt: Date.now() });
    runGenerationTask(id, body).catch((e) => updateTask(id, { status: 'error', error: e.message }));
    return send(res, 200, { taskId: id });
  }

  if (req.method === 'POST' && p === '/api/revise') {
    const body = await readBody(req);
    const id = uid('task');
    tasks.set(id, { id, status: 'queued', progress: 0, results: [], createdAt: Date.now() });
    runRevisionTask(id, body).catch((e) => updateTask(id, { status: 'error', error: e.message }));
    return send(res, 200, { taskId: id });
  }

  // 本地叠加文字：保存到指定图片的新版本，不调用任何 AI 接口
  if (req.method === 'POST' && p === '/api/overlay') {
    const body = await readBody(req);
    const dataUrl = String(body.dataUrl || '');
    const m = dataUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/s);
    if (!m) return send(res, 400, { error: '图片格式不正确' });
    const project = readJSON(projectPath(body.projectId), null);
    if (!project) return send(res, 404, { error: '项目不存在' });
    const idx = (project.images || []).findIndex((i) => i.id === body.assetId);
    if (idx < 0) return send(res, 404, { error: '图片不存在' });
    const file = uid('ovl') + '.png';
    fs.writeFileSync(path.join(OUTPUT_DIR, file), Buffer.from(m[2], 'base64'));
    const version = { file, instruction: '本地文字叠加：' + String(body.text || '').slice(0, 40), createdAt: Date.now() };
    project.images[idx].versions = project.images[idx].versions || [];
    project.images[idx].versions.push(version);
    project.images[idx].file = file;
    project.updatedAt = new Date().toISOString();
    writeJSON(projectPath(body.projectId), project);
    return send(res, 200, { file, version });
  }

  if (req.method === 'POST' && p === '/api/video') {
    const body = await readBody(req);
    const id = uid('task');
    tasks.set(id, { id, status: 'queued', progress: 0, results: [], createdAt: Date.now() });
    runVideoTask(id, body).catch((e) => updateTask(id, { status: 'error', error: e.message }));
    return send(res, 200, { taskId: id });
  }

  if (req.method === 'GET' && p.startsWith('/api/task/')) {
    const id = p.split('/').pop();
    const t = tasks.get(id);
    if (!t) return send(res, 404, { error: '任务不存在' });
    return send(res, 200, { task: t });
  }

  if (req.method === 'GET' && p.startsWith('/api/download/')) {
    const id = p.split('/').pop();
    const project = readJSON(projectPath(id), null);
    if (!project) return send(res, 404, { error: '项目不存在' });
    const files = [];
    const chosen = (project.master?.assetId)
      ? (project.images || []).filter((i) => i.id === project.master.assetId)
      : [];
    const others = (project.images || []).filter((i) => i.id !== project.master?.assetId);
    for (const img of [...chosen, ...others]) {
      if (!img?.file) continue;
      const f = path.join(OUTPUT_DIR, img.file);
      if (!fs.existsSync(f)) continue;
      const vSuffix = versionSuffix(img.version);
      files.push({ name: `${safeName(project.name)}.${img.variantCode || 'PT'}.${vSuffix}.png`, data: fs.readFileSync(f) });
    }
    if (!files.length) return send(res, 400, { error: '没有可下载的图片' });
    const zip = makeZip(files);
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="product-images.zip"`,
      'Content-Length': zip.length,
    });
    return res.end(zip);
  }

  return send(res, 404, { error: '未知接口' });
}

ensureDirs();
const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error('[server error]', e);
    if (!res.headersSent) send(res, 500, { error: e.message || '服务器错误' });
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n  Image Studio（多平台 AI 电商美工）已启动`);
  console.log(`  打开浏览器访问: http://127.0.0.1:${PORT}\n`);
  console.log(`  关闭服务: 在此窗口按 Ctrl+C\n`);
});
