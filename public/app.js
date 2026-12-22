'use strict';

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------
const S = {
  project: null,
  config: null,
  prompts: null,
  selected: new Set(['main', 'scene-home', 'detail', 'benefit', 'size']),
  selectedVersions: new Set(['sq']),
  platform: 'amazon',
  platforms: {},
  context: {},
  rules: null,
  rulesDefaults: null,
  currentAsset: null,
  currentVersionFile: null,
  qcCache: {},          // file -> QC 结果（本地质检缓存，零 token）
  videoPreset: 'overview',
  taskPoll: null,
};

const $ = (id) => document.getElementById(id);
const api = async (path, options = {}) => {
  const init = { method: options.method || 'GET', headers: { 'Content-Type': 'application/json' } };
  if (options.body) init.body = JSON.stringify(options.body);
  const r = await fetch(path, init);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
};

function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 2600);
}

function imgSrc(file) { return file ? `/output/${encodeURIComponent(file)}` : ''; }

// ---------------------------------------------------------------------------
// 多平台（国内 + 跨境）
// ---------------------------------------------------------------------------
function currentPlatform() {
  return S.platforms[S.platform] || S.platforms.amazon || { name: '亚马逊', versions: [], qc: {}, video: {}, rules: { groups: [], foot: '' } };
}
function platformVersions() { return currentPlatform().versions || []; }

// 按图片所属平台查版本信息（兼容旧 pc/mobile 与新版 sq/v34 等）
function versionInfoOf(asset) {
  const pl = S.platforms[asset.platform || S.platform] || currentPlatform();
  const v = (pl.versions || []).find((x) => x.id === asset.version);
  if (v) return v;
  return S.prompts?.outputVersions?.[asset.version] || null;
}

function renderPlatformSelect() {
  const sel = $('platformSelect');
  if (!sel) return;
  sel.innerHTML = '';
  const groups = {};
  Object.entries(S.platforms).forEach(([id, p]) => {
    (groups[p.group || '其他'] = groups[p.group || '其他'] || []).push([id, p]);
  });
  Object.entries(groups).forEach(([g, list]) => {
    const og = document.createElement('optgroup');
    og.label = g === '跨境' ? '跨境电商' : g === '国内' ? '国内电商' : g;
    list.forEach(([id, p]) => {
      const o = document.createElement('option');
      o.value = id;
      o.textContent = p.name;
      og.appendChild(o);
    });
    sel.appendChild(og);
  });
  sel.value = S.platform;
}

// 切换平台：保存 + 联动刷新版本/模板/规范/视频/质检
async function setPlatform(id, opts = {}) {
  if (!S.platforms[id]) return;
  S.platform = id;
  const pl = currentPlatform();
  // 版本选择重置为该平台默认（保留多选能力）
  S.selectedVersions = new Set([pl.defaultVersion || (pl.versions[0] && pl.versions[0].id) || 'sq']);
  if (S.project && opts.save !== false) {
    try { await api('/api/platform', { method: 'POST', body: { projectId: S.project.id, platform: id } }); S.project.platform = id; } catch (e) { /* 离线时忽略 */ }
  }
  applyPlatformUI();
  if (opts.notify !== false) toast(`已切换到「${pl.name}」，规范/尺寸/质检已同步`);
}

// 把当前平台的配置刷到各个 UI 区域
function applyPlatformUI() {
  const pl = currentPlatform();
  renderVersionOptions();
  renderTemplates();
  renderVideoSpec();
  // 规范栏标题
  const titleEl = $('rulesTitleText');
  if (titleEl) titleEl.textContent = `${pl.name}规范速查`;
  // 建议组合文案
  const advice = $('adviceBox');
  if (advice) {
    const verNames = (pl.versions || []).map((v) => `${v.name}（${v.ratio}）`).join(' + ');
    advice.innerHTML = `<b>${escapeHtml(pl.name)}建议：</b>主图 + 场景图 + 细节图 + 卖点图 + 尺寸图。输出版本：${escapeHtml(verNames || '方图')}。在主图上点「设为主图」后，后续所有图都以它为准，产品不会变形。`;
  }
  // 站点选择仅亚马逊有意义
  const marketWrap = $('marketWrap');
  if (marketWrap) marketWrap.style.display = S.platform === 'amazon' ? '' : 'none';
  loadRules(S.platform);
}

function renderVideoSpec() {
  const el = $('videoSpecBox');
  if (!el) return;
  const pl = currentPlatform();
  const v = pl.video || {};
  el.innerHTML = `<b>${escapeHtml(pl.name)}视频规范</b>
    <div>比例 ${(v.ratios || []).join(' / ') || '1:1'} · 时长 ${escapeHtml(v.duration || '15–60 秒')} · ≤${v.maxMB || 100}MB</div>
    <div>${escapeHtml(v.note || 'MP4，产品清晰可见，无第三方品牌与促销 CTA')}</div>`;
}

$('platformSelect').onchange = (e) => setPlatform(e.target.value);

// ---------------------------------------------------------------------------
// rules workbench (可编辑规范)
// ---------------------------------------------------------------------------
const DOT_OPTIONS = [['ok', '绿'], ['blue', '蓝'], ['purple', '紫']];
let rulesDraft = null; // 编辑弹窗里的临时副本

async function loadRules(platformId) {
  const pid = platformId || S.platform;
  const { rules, defaults } = await api('/api/rules?platform=' + encodeURIComponent(pid));
  S.rules = rules;
  S.rulesDefaults = defaults;
  renderRulesSidebar();
}

function renderRulesSidebar() {
  const rules = S.rules || { groups: [], foot: '' };
  const body = $('rulesBody');
  body.innerHTML = '';
  (rules.groups || []).forEach((g) => {
    const items = (g.items || []).map((s) => `<li>${escapeHtml(s)}</li>`).join('');
    if (!items) return;
    const block = document.createElement('div');
    block.className = 'rule-block';
    block.innerHTML = `<div class="rule-head"><span class="dot ${g.dot || 'blue'}"></span>${escapeHtml(g.title || '')}</div><ul>${items}</ul>`;
    body.appendChild(block);
  });
  if (rules.foot) {
    const foot = document.createElement('div');
    foot.className = 'rules-foot';
    foot.textContent = rules.foot;
    body.appendChild(foot);
  }
  $('rulesCustomBadge').classList.toggle('hidden', !rules.customized);
  $('rulesInjectToggle').checked = !!rules.injectIntoPrompt;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function openRulesModal() {
  // 深拷贝当前规范作为草稿，取消则丢弃
  rulesDraft = JSON.parse(JSON.stringify(S.rules || S.rulesDefaults || { groups: [], foot: '' }));
  renderRulesEditor();
  $('rulesInjectModal').checked = !!rulesDraft.injectIntoPrompt;
  $('rulesFootInput').value = rulesDraft.foot || '';
  $('rulesModal').classList.remove('hidden');
}

function renderRulesEditor() {
  const box = $('rulesEditor');
  box.innerHTML = '';
  (rulesDraft.groups || []).forEach((g, gi) => {
    const card = document.createElement('div');
    card.className = 'rule-edit-group';
    const dotBtns = DOT_OPTIONS.map(([v, label]) =>
      `<button class="rule-edit-dot dot ${v}" data-dot="${v}" title="${label}色" style="${g.dot === v ? 'outline:2px solid var(--brand);outline-offset:1px' : ''}"></button>`).join('');
    const rows = (g.items || []).map((it, ii) =>
      `<div class="rule-edit-row"><input class="input" data-g="${gi}" data-i="${ii}" value="${escapeHtml(it)}"><button class="icon-btn" data-del-item="${gi}:${ii}">✕</button></div>`).join('');
    card.innerHTML = `
      <div class="rule-edit-head">
        ${dotBtns}
        <input class="input" data-group-title="${gi}" value="${escapeHtml(g.title || '')}" placeholder="分组标题">
        <button class="rule-group-del" data-del-group="${gi}">删除分组</button>
      </div>
      <div class="rule-edit-items">${rows}</div>
      <button class="rule-add-item" data-add-item="${gi}">+ 添加一条</button>`;
    box.appendChild(card);
  });
}

// 事件委托：编辑草稿
$('rulesEditor').addEventListener('input', (e) => {
  const t = e.target;
  if (t.dataset.groupTitle !== undefined) {
    rulesDraft.groups[Number(t.dataset.groupTitle)].title = t.value;
  } else if (t.dataset.g !== undefined && t.dataset.i !== undefined) {
    rulesDraft.groups[Number(t.dataset.g)].items[Number(t.dataset.i)] = t.value;
  }
});
$('rulesEditor').addEventListener('click', (e) => {
  const t = e.target.closest('button');
  if (!t) return;
  if (t.dataset.dot) {
    const gi = Number(t.closest('.rule-edit-group').querySelector('[data-group-title]').dataset.groupTitle);
    rulesDraft.groups[gi].dot = t.dataset.dot;
    renderRulesEditor();
  } else if (t.dataset.addItem !== undefined) {
    rulesDraft.groups[Number(t.dataset.addItem)].items.push('');
    renderRulesEditor();
  } else if (t.dataset.delItem) {
    const [gi, ii] = t.dataset.delItem.split(':').map(Number);
    rulesDraft.groups[gi].items.splice(ii, 1);
    renderRulesEditor();
  } else if (t.dataset.delGroup !== undefined) {
    rulesDraft.groups.splice(Number(t.dataset.delGroup), 1);
    renderRulesEditor();
  }
});

$('editRulesBtn').onclick = openRulesModal;
$('closeRulesBtn').onclick = () => $('rulesModal').classList.add('hidden');
$('rulesModal').onclick = (e) => { if (e.target === $('rulesModal')) $('rulesModal').classList.add('hidden'); };
$('addRuleGroupBtn').onclick = () => {
  rulesDraft.groups.push({ id: 'g' + Date.now().toString(36), title: '新分组', dot: 'blue', items: [''] });
  renderRulesEditor();
};

$('rulesInjectToggle').onchange = async (e) => {
  // 右侧开关直接保存注入偏好（规范内容不变）
  const payload = { ...(S.rules || S.rulesDefaults), platform: S.platform, injectIntoPrompt: e.target.checked };
  const { rules } = await api('/api/rules', { method: 'POST', body: payload });
  S.rules = rules;
  renderRulesSidebar();
  toast(e.target.checked ? '规范将带入提示词' : '规范不再带入提示词');
};

$('saveRulesBtn').onclick = async () => {
  rulesDraft.injectIntoPrompt = $('rulesInjectModal').checked;
  rulesDraft.foot = $('rulesFootInput').value.trim();
  // 清理空条目和空分组
  rulesDraft.groups = (rulesDraft.groups || []).map((g) => ({
    ...g,
    items: (g.items || []).map((s) => String(s).trim()).filter(Boolean),
  })).filter((g) => g.title.trim() || g.items.length);
  rulesDraft.platform = S.platform;
  const { rules } = await api('/api/rules', { method: 'POST', body: rulesDraft });
  S.rules = rules;
  renderRulesSidebar();
  $('rulesModal').classList.add('hidden');
  toast(`「${currentPlatform().name}」规范已保存（按平台独立存储）`);
};

$('resetRulesBtn').onclick = async () => {
  if (!window.confirm(`恢复「${currentPlatform().name}」的官方默认规范？该平台你自定义的规范会被覆盖。`)) return;
  const { rules } = await api('/api/rules/reset', { method: 'POST', body: { platform: S.platform } });
  S.rules = rules;
  renderRulesSidebar();
  openRulesModal(); // 重新载入草稿
  toast('已恢复该平台默认规范');
};

// ---------------------------------------------------------------------------
// navigation
// ---------------------------------------------------------------------------
function go(step) {
  document.querySelectorAll('.step').forEach((b) => b.classList.toggle('active', b.dataset.step === step));
  document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${step}`));
  if (step === 'studio') { renderGallery(); refreshVideoAssets(); }
  if (step === 'video') refreshVideoAssets();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

document.querySelectorAll('.step').forEach((b) => b.addEventListener('click', () => go(b.dataset.step)));
$('toStudioBtn').onclick = () => go('studio');
$('backUploadBtn').onclick = () => go('upload');

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------
async function init() {
  try {
    const boot = await api('/api/config');
    S.config = boot.config;
    S.prompts = boot.prompts;
    S.platforms = boot.prompts.platforms || {};
    S.platform = boot.prompts.defaultPlatform || 'amazon';
    renderPlatformSelect();
    renderContextFields();
    renderVideoPresets();
    await loadProjects();
  } catch (e) {
    toast('初始化失败：' + e.message);
  }
}

async function loadProjects(selectId) {
  const { projects } = await api('/api/projects');
  const sel = $('projectSelect');
  sel.innerHTML = '';
  if (!projects.length) {
    const p = await api('/api/projects', { method: 'POST', body: { name: '我的产品', platform: S.platform } });
    S.project = p.project;
    sel.innerHTML = `<option value="${p.project.id}">${p.project.name}</option>`;
    applyPlatformUI();
    return;
  }
  projects.forEach((p) => {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = p.name + (p.imageCount ? ` (${p.imageCount}张)` : '');
    sel.appendChild(o);
  });
  const target = selectId || projects[0].id;
  sel.value = target;
  await openProject(target);
}

async function openProject(id) {
  const { project } = await api('/api/project/' + encodeURIComponent(id));
  S.project = project;
  S.context = project.context || {};
  // 同步项目平台（旧项目无 platform 字段时回退默认）
  const pid = project.platform || S.prompts.defaultPlatform || 'amazon';
  if (S.platforms[pid]) {
    S.platform = pid;
    const sel = $('platformSelect'); if (sel) sel.value = pid;
    const pl = currentPlatform();
    S.selectedVersions = new Set([pl.defaultVersion || (pl.versions[0] && pl.versions[0].id) || 'sq']);
    applyPlatformUI();
  }
  fillContextFields();
  if (project.source?.file) {
    $('sourcePreview').innerHTML = `<img src="${imgSrc(project.source.file)}" alt="产品图">`;
    $('sourceInfo').textContent = `已上传 · ${project.source.width || '?'}×${project.source.height || '?'}`;
  } else {
    $('sourcePreview').innerHTML = '<div class="preview-empty">还没有上传</div>';
    $('sourceInfo').textContent = '';
  }
  renderGallery();
  refreshVideoAssets();
}

$('projectSelect').onchange = (e) => openProject(e.target.value);
$('newProjectBtn').onclick = async () => {
  const { project } = await api('/api/projects', { method: 'POST', body: { name: '新产品 ' + new Date().toLocaleDateString('zh-CN') } });
  await loadProjects(project.id);
  toast('新项目已创建');
};

// ---------------------------------------------------------------------------
// upload + local compression (省 token)
// ---------------------------------------------------------------------------
const drop = $('dropZone');
const fileInput = $('fileInput');
drop.onclick = () => fileInput.click();
drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('drag'); };
drop.ondragleave = () => drop.classList.remove('drag');
drop.ondrop = (e) => {
  e.preventDefault(); drop.classList.remove('drag');
  if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]);
};
fileInput.onchange = (e) => { if (e.target.files[0]) handleFile(e.target.files[0]); };

async function handleFile(file) {
  if (!file.type.startsWith('image/')) return toast('请选择图片文件');
  const maxEdge = S.config?.ui?.compressLongEdge || 1280;
  const quality = S.config?.ui?.compressQuality || 0.86;
  const dataUrl = await compressImage(file, maxEdge, quality);
  const orig = await getImageSize(URL.createObjectURL(file));
  const next = await getImageSize(dataUrl);
  $('compressInfo').textContent = `已本地压缩：${orig.w}×${orig.h} → ${next.w}×${next.h}（发送更小，更省 token）`;
  if (!S.project) return toast('请先创建项目');
  await api('/api/upload', { method: 'POST', body: { projectId: S.project.id, dataUrl, width: next.w, height: next.h } });
  await openProject(S.project.id);
  toast('产品图已上传');
}

function compressImage(file, maxEdge, quality) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, maxEdge / Math.max(img.width, img.height));
        const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        resolve(c.toDataURL('image/jpeg', quality));
      };
      img.onerror = reject;
      img.src = reader.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function getImageSize(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ w: img.width, h: img.height });
    img.onerror = () => resolve({ w: 0, h: 0 });
    img.src = src;
  });
}

// ---------------------------------------------------------------------------
// project context（上下文工程：可选，填了更准）
// ---------------------------------------------------------------------------
function renderContextFields() {
  const grid = $('contextGrid');
  grid.innerHTML = '';
  const fields = S.prompts?.contextFields || [];
  fields.forEach((f) => {
    const wrap = document.createElement('div');
    wrap.className = 'ctx-field' + (f.max > 80 ? ' wide' : '');
    wrap.innerHTML = `
      <label class="ctx-label">${f.label}<span class="ctx-hint">${f.hint || ''}</span></label>
      <input class="ctx-input" data-key="${f.key}" maxlength="${f.max || 120}" placeholder="${f.placeholder || ''}">`;
    grid.appendChild(wrap);
  });
  updateContextCount();
}

function fillContextFields() {
  document.querySelectorAll('.ctx-input').forEach((el) => {
    el.value = S.context[el.dataset.key] || '';
  });
  updateContextCount();
}

function readContextFields() {
  const ctx = {};
  document.querySelectorAll('.ctx-input').forEach((el) => {
    const v = el.value.trim();
    if (v) ctx[el.dataset.key] = v;
  });
  return ctx;
}

function updateContextCount() {
  const n = Object.keys(S.context).filter((k) => S.context[k]).length;
  const total = (S.prompts?.contextFields || []).length;
  $('contextFilled').textContent = `${n}/${total} 已填`;
}

$('contextToggle').onclick = () => {
  $('contextToggle').closest('.context-box').classList.toggle('open');
};

$('saveContextBtn').onclick = async () => {
  if (!S.project) return toast('请先创建项目');
  S.context = readContextFields();
  await api('/api/context', { method: 'POST', body: { projectId: S.project.id, context: S.context } });
  updateContextCount();
  $('contextSaved').textContent = '✓ 已保存，下次生成自动带上';
  setTimeout(() => { $('contextSaved').textContent = ''; }, 4000);
  toast('上下文已保存');
};

$('clearContextBtn').onclick = () => {
  document.querySelectorAll('.ctx-input').forEach((el) => { el.value = ''; });
  S.context = {};
  updateContextCount();
  $('contextSaved').textContent = '已清空（记得点保存）';
  setTimeout(() => { $('contextSaved').textContent = ''; }, 4000);
};

$('previewPromptBtn').onclick = async () => {
  if (!S.project) return toast('请先创建项目');
  const firstKey = [...S.selected][0] || 'main';
  const helper = $('helperHint').value.trim();
  const { prompt, estimatedChars, platform } = await api('/api/preview-prompt', {
    method: 'POST',
    body: { projectId: S.project.id, key: firstKey, hint: helper, platform: S.platform },
  });
  $('promptText').textContent = prompt;
  $('promptMeta').textContent = `平台「${platform || currentPlatform().name}」· 以「${S.prompts?.templates?.[firstKey]?.name || firstKey}」为例 · 共 ${estimatedChars} 字符 · 约 ${Math.ceil(estimatedChars / 4)} token`;
  $('promptModal').classList.remove('hidden');
};
$('closePromptBtn').onclick = () => $('promptModal').classList.add('hidden');
$('promptModal').onclick = (e) => { if (e.target === $('promptModal')) $('promptModal').classList.add('hidden'); };

// ---------------------------------------------------------------------------
// output versions
// ---------------------------------------------------------------------------
function renderVersionOptions() {
  const box = $('versionOptions');
  box.innerHTML = '';
  const versions = platformVersions();
  // 清理掉不属于当前平台的已选版本
  const validIds = new Set(versions.map((v) => v.id));
  [...S.selectedVersions].forEach((id) => { if (!validIds.has(id)) S.selectedVersions.delete(id); });
  if (!S.selectedVersions.size && versions.length) S.selectedVersions.add(versions[0].id);
  versions.forEach((v) => {
    const key = v.id;
    const el = document.createElement('div');
    el.className = 'vopt' + (S.selectedVersions.has(key) ? ' checked' : '');
    el.innerHTML = `
      <span class="vopt-check">✓</span>
      <span class="vopt-body">
        <span class="vopt-name">${escapeHtml(v.name)} · ${v.ratio}</span>
        <span class="vopt-desc">${escapeHtml(v.desc || '')}</span>
        <span class="vopt-size">生成 ${v.size} → 上传 ${escapeHtml(v.targetPx || '')}</span>
      </span>`;
    el.onclick = () => {
      if (S.selectedVersions.has(key)) {
        if (S.selectedVersions.size === 1) return toast('至少保留一个版本');
        S.selectedVersions.delete(key);
      } else S.selectedVersions.add(key);
      el.classList.toggle('checked', S.selectedVersions.has(key));
      updateSelectionInfo();
    };
    box.appendChild(el);
  });
  updateSelectionInfo();
}

// ---------------------------------------------------------------------------
// templates
// ---------------------------------------------------------------------------
function renderTemplates() {
  const grid = $('templateGrid');
  grid.innerHTML = '';
  const pl = currentPlatform();
  Object.entries(S.prompts.templates || {}).forEach(([key, t]) => {
    const el = document.createElement('div');
    el.className = 'tpl' + (S.selected.has(key) ? ' checked' : '');
    el.dataset.key = key;
    const displayName = key === 'main' ? `${t.name} · ${pl.name}` : t.name;
    const displayDesc = key === 'main' ? `按${pl.name}规范：背景/占比/比例自动适配` : (t.desc || '');
    el.innerHTML = `
      <div class="tpl-top">
        <span class="tpl-icon">${t.icon || '🖼️'}</span>
        <span class="tpl-name">${escapeHtml(displayName)}</span>
        <span class="tpl-check">✓</span>
      </div>
      <div class="tpl-desc">${escapeHtml(displayDesc)}</div>
      <div class="tpl-meta"><span>${t.ratio || '1:1'}</span><span>${t.variantCode || 'PT'}</span></div>`;
    el.onclick = () => {
      if (S.selected.has(key)) S.selected.delete(key); else S.selected.add(key);
      el.classList.toggle('checked', S.selected.has(key));
      updateSelectionInfo();
    };
    grid.appendChild(el);
  });
  updateSelectionInfo();
}

function updateSelectionInfo() {
  const n = S.selected.size, v = S.selectedVersions.size;
  $('selectedCount').textContent = n;
  $('versionCount').textContent = v;
  $('totalCount').textContent = n * v;
}

$('selectAllBtn').onclick = () => {
  Object.keys(S.prompts.templates || {}).forEach((k) => S.selected.add(k));
  document.querySelectorAll('.tpl').forEach((e) => e.classList.add('checked'));
  updateSelectionInfo();
};
$('clearAllBtn').onclick = () => {
  S.selected.clear();
  document.querySelectorAll('.tpl').forEach((e) => e.classList.remove('checked'));
  updateSelectionInfo();
};

// ---------------------------------------------------------------------------
// generate + poll
// ---------------------------------------------------------------------------
$('generateBtn').onclick = async () => {
  if (!S.project) return toast('请先创建项目');
  if (!S.project.source?.file) return toast('请先上传产品图');
  if (!S.selected.size) return toast('请至少选择一种图');
  const cfg = S.config?.image || {};
  if (!cfg.apiKey) return toast('请先在「设置」里填写图像接口 API Key');

  // 保存上下文（若用户改了但没点保存，生成时一并保存，避免遗漏）
  const liveCtx = readContextFields();
  if (JSON.stringify(liveCtx) !== JSON.stringify(S.context)) {
    await api('/api/context', { method: 'POST', body: { projectId: S.project.id, context: liveCtx } });
    S.context = liveCtx;
    updateContextCount();
  }
  // 站点风格仅对亚马逊有意义
  const marketExtra = S.platform === 'amazon' ? (
    $('marketSelect').value === 'JP' ? 'Marketplace: Japan. Natural Japanese consumer aesthetic.' :
    $('marketSelect').value === 'DE' ? 'Marketplace: Germany. Clean, precise, understated aesthetic.' :
    $('marketSelect').value === 'UK' ? 'Marketplace: United Kingdom. Natural premium aesthetic.' : '') : '';
  const helperHint = $('helperHint').value.trim();
  const verMap = {};
  platformVersions().forEach((v) => { verMap[v.id] = v; });
  const units = [];
  for (const key of S.selected) {
    for (const version of S.selectedVersions) {
      const tpl = S.prompts.templates[key] || {};
      const ver = verMap[version] || {};
      const vertical = ver.ratio && ver.ratio !== '1:1' && ver.ratio !== '16:9';
      units.push({
        key,
        version,
        name: `${tpl.name || key} · ${ver.name || version}`,
        size: ver.size || tpl.size,
        ratio: ver.ratio || tpl.ratio || '1:1',
        extra: marketExtra + (vertical ? ` Vertical ${ver.ratio} composition for mobile shopping. Keep the whole product clearly visible.` : ''),
        // 辅助提示词作为 hint 传，后端会把它放在提示词最末尾（attention anchoring）
        hint: helperHint,
      });
    }
  }

  const btn = $('generateBtn');
  btn.disabled = true;
  $('genProgress').classList.remove('hidden');
  try {
    const { taskId } = await api('/api/generate', { method: 'POST', body: { projectId: S.project.id, platform: S.platform, units } });
    await pollTask(taskId, {
      onProgress: (t) => {
        $('genStatus').textContent = t.current ? `正在生成：${t.current}` : '生成中…';
        $('genPercent').textContent = t.progress + '%';
        $('genFill').style.width = t.progress + '%';
      },
      onDone: async (t) => {
        await openProject(S.project.id);
        const ok = (t.results || []).filter((r) => !r.error).length;
        const bad = (t.results || []).filter((r) => r.error);
        $('genProgress').classList.add('hidden');
        toast(`已生成 ${ok} 张图` + (bad.length ? `，${bad.length} 张失败` : ''));
        document.querySelector('.gallery-head')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      },
    });
  } catch (e) {
    toast('生成失败：' + e.message);
  } finally {
    btn.disabled = false;
  }
};

function pollTask(taskId, handlers) {
  return new Promise((resolve, reject) => {
    const timer = setInterval(async () => {
      try {
        const { task } = await api('/api/task/' + taskId);
        handlers.onProgress?.(task);
        if (task.status === 'done') { clearInterval(timer); resolve(task); }
        else if (task.status === 'error') { clearInterval(timer); reject(new Error(task.error || '任务失败')); }
      } catch (e) {
        clearInterval(timer); reject(e);
      }
    }, 1800);
    S.taskPoll = timer;
  });
}

// ---------------------------------------------------------------------------
// 本地质检（零 token：Canvas 读像素，不发任何请求）
// ---------------------------------------------------------------------------
const QC_STATUS = { pass: '✓', warn: '!', fail: '✕', skip: '–' };
const QC_LABEL = { pass: '通过', warn: '待优化', fail: '不合格', skip: '跳过' };

// 异步加载图片并质检，结果写入缓存；onDone 回调拿到结果
function runQC(asset, onDone) {
  if (!window.QC) return onDone?.(null);
  const file = asset.file;
  if (S.qcCache[file]) return onDone?.(S.qcCache[file]);
  const img = new Image();
  img.onload = () => {
    let result;
    try {
      const pl = S.platforms[asset.platform || S.platform] || currentPlatform();
      const ver = (pl.versions || []).find((v) => v.id === asset.version);
      result = QC.check(img, {
        key: asset.key, version: asset.version, ratio: asset.ratio, size: asset.size,
        qc: pl.qc || {}, expectRatio: (ver && ver.ratio) || asset.ratio,
      });
    } catch (e) {
      result = { status: 'skip', checks: [{ label: '质检出错', status: 'skip', detail: e.message }], fail: 0, warn: 0 };
    }
    S.qcCache[file] = result;
    onDone?.(result);
  };
  img.onerror = () => {
    const result = { status: 'skip', checks: [{ label: '图片加载失败', status: 'skip', detail: '无法读取图片' }], fail: 0, warn: 0 };
    S.qcCache[file] = result;
    onDone?.(result);
  };
  img.src = imgSrc(file);
}

// 把质检结果画成卡片上的小徽章
function paintBadge(card, result) {
  if (!card) return;
  const old = card.querySelector('.qc-badge');
  if (old) old.remove();
  if (!result) return;
  const badge = document.createElement('span');
  badge.className = 'qc-badge ' + result.status;
  const n = result.fail ? `${result.fail} 项不合格` : result.warn ? `${result.warn} 项待优化` : '全部通过';
  badge.textContent = QC_STATUS[result.status] + ' ' + QC_LABEL[result.status] + (result.status === 'pass' ? '' : ' · ' + n);
  badge.title = result.checks.map((c) => `${QC_STATUS[c.status]} ${c.label}：${c.detail}`).join('\n');
  const meta = card.querySelector('.gcard-meta');
  if (meta) meta.prepend(badge);
}

// 渲染编辑弹窗里的质检面板
function renderQCPanel(asset) {
  const panel = $('qcPanel');
  if (!panel) return;
  const result = S.qcCache[asset.file];
  if (!result) { panel.innerHTML = ''; panel.classList.add('hidden'); return; }
  panel.classList.remove('hidden');
  const rows = result.checks.map((c) => {
    const fixBtn = c.fix ? `<button class="qc-fix" data-fix="${escapeAttr(c.fix)}">→ 按这个改</button>` : '';
    return `<div class="qc-row">
      <span class="qc-icon ${c.status}">${QC_STATUS[c.status]}</span>
      <div class="qc-row-body">
        <div class="qc-row-label">${escapeHtml(c.label)}</div>
        <div class="qc-row-detail">${escapeHtml(c.detail)}</div>
        ${fixBtn}
      </div>
    </div>`;
  }).join('');
  const head = `<div class="qc-panel-title">本地质检 <span class="note">${QC_LABEL[result.status]} · 不消耗 token</span></div>`;
  panel.innerHTML = head + rows + '<div class="qc-foot">仅检测像素可客观判断的项（白底/裁切/占比/尺寸/比例）。文字、Logo、商标等请人工核对。</div>';
  panel.querySelectorAll('.qc-fix').forEach((b) => {
    b.onclick = () => {
      const input = $('instructionInput');
      input.value = b.dataset.fix;
      input.focus();
      toast('已填入修改指令，点「发指令修改」即可（会消耗 token）');
    };
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escapeAttr(s) { return escapeHtml(s); }

// 质检全部并刷新汇总
async function qcAll() {
  const imgs = (S.project?.images || []).filter((i) => !i.error);
  if (!imgs.length) return toast('还没有图片可质检');
  let pass = 0, bad = 0, pending = imgs.length;
  const updateSummary = () => {
    const el = $('qcSummary');
    if (!el) return;
    el.innerHTML = `质检 <b class="good">${pass} 通过</b> · <b class="bad">${bad} 待处理</b>` + (pending ? ` · ${pending} 检测中` : '');
  };
  updateSummary();
  await Promise.all(imgs.map((asset) => new Promise((resolve) => {
    runQC(asset, (result) => {
      if (result?.status === 'pass') pass++; else if (result) bad++;
      pending--;
      const card = document.querySelector(`.gcard[data-id="${asset.id}"]`);
      paintBadge(card, result);
      updateSummary();
      resolve();
    });
  })));
  toast('本地质检完成（未消耗 token）');
}

$('qcAllBtn').onclick = qcAll;

// ---------------------------------------------------------------------------
// gallery
// ---------------------------------------------------------------------------
function renderGallery() {
  const g = $('gallery');
  if (!S.project || !(S.project.images || []).length) {
    g.innerHTML = '<div class="preview-empty" style="grid-column:1/-1;min-height:220px">还没有图片。去第 2 步勾选并生成吧。</div>';
    return;
  }
  g.innerHTML = '';
  S.project.images.forEach((img) => {
    const card = document.createElement('div');
    card.className = 'gcard' + (img.error ? ' err-card' : '');
    card.dataset.id = img.id;
    if (img.error) {
      card.innerHTML = `<div class="gcard-img">生成失败：${img.error}</div><div class="gcard-body"><div class="gcard-name">${img.name || img.key}</div></div>`;
      g.appendChild(card);
      return;
    }
    const isMaster = S.project.master?.assetId === img.id;
    const ver = versionInfoOf(img);
    const vLabel = ver ? `${ver.name} ${ver.ratio}` : '';
    card.innerHTML = `
      <div class="gcard-img"><img src="${imgSrc(img.file)}" alt="${img.name}"></div>
      <div class="gcard-body">
        <div class="gcard-name">${(S.prompts?.templates?.[img.key]?.name) || img.name} <span class="gcard-code">${img.variantCode || 'PT'}</span></div>
        <div class="gcard-meta">
          <span>${vLabel ? `<span class="v-badge">${vLabel}</span>` : ''} ${isMaster ? '<span class="master-badge">主图</span>' : ''}</span>
          <span>${(img.versions || []).length} 版</span>
        </div>
      </div>`;
    // 先放一个"检测中"徽章，异步质检完成后替换；全程不发请求、不花 token
    const pending = document.createElement('span');
    pending.className = 'qc-badge pending';
    pending.textContent = '⋯ 检测中';
    metaPlaceholder(card).prepend(pending);
    runQC(img, (result) => paintBadge(card, result));
    card.onclick = () => openEdit(img);
    g.appendChild(card);
  });
  updateGallerySummary();
}

function metaPlaceholder(card) { return card.querySelector('.gcard-meta') || card.querySelector('.gcard-body'); }

function updateGallerySummary() {
  const el = $('qcSummary');
  if (!el) return;
  const imgs = (S.project?.images || []).filter((i) => !i.error);
  const done = imgs.filter((i) => S.qcCache[i.file]);
  const pass = done.filter((i) => S.qcCache[i.file].status === 'pass').length;
  const bad = done.length - pass;
  el.innerHTML = done.length
    ? `质检 <b class="good">${pass} 通过</b> · <b class="bad">${bad} 待处理</b>` + (done.length < imgs.length ? ` · ${imgs.length - done.length} 检测中` : '')
    : '';
}

$('downloadBtn').onclick = () => {
  if (!S.project) return toast('请先选择项目');
  window.location.href = `/api/download/${encodeURIComponent(S.project.id)}`;
};

// ---------------------------------------------------------------------------
// edit modal
// ---------------------------------------------------------------------------
function openEdit(asset) {
  S.currentAsset = asset;
  S.currentVersionFile = asset.file;
  const ver = versionInfoOf(asset);
  const plName = (S.platforms[asset.platform || S.platform] || currentPlatform()).name;
  $('editTitle').textContent = '修改：' + (S.prompts?.templates?.[asset.key]?.name || asset.name || asset.key) + (ver ? `（${ver.name} ${ver.ratio}）` : '') + ` · ${plName}`;
  $('editImage').src = imgSrc(asset.file);
  $('instructionInput').value = '';
  $('reviseStatus').textContent = '';
  $('reviseStatus').className = 'status-line';
  renderVersions();
  if (S.qcCache[asset.file]) {
    renderQCPanel(asset);
  } else {
    renderQCPanel({ ...asset, file: '__loading__' }); // 先清空面板
    runQC(asset, () => renderQCPanel(asset));
  }
  $('editModal').classList.remove('hidden');
}

function renderVersions() {
  const a = S.currentAsset;
  const box = $('versionList');
  box.innerHTML = '';
  $('versionLabel').textContent = `共 ${(a.versions || []).length} 版`;
  (a.versions || []).forEach((v, i) => {
    const chip = document.createElement('button');
    chip.className = 'vchip' + (v.file === S.currentVersionFile ? ' active' : '');
    chip.textContent = `V${i + 1}` + (v.instruction ? ' · ' + v.instruction.slice(0, 12) : '');
    chip.title = v.instruction || '初始版本';
    chip.onclick = () => {
      S.currentVersionFile = v.file;
      $('editImage').src = imgSrc(v.file);
      renderVersions();
      // 对该版本图片做本地质检，再刷新面板
      const qcAsset = { ...a, file: v.file };
      runQC(qcAsset, () => renderQCPanel(qcAsset));
    };
    box.appendChild(chip);
  });
}

$('closeModalBtn').onclick = () => $('editModal').classList.add('hidden');
$('editModal').onclick = (e) => { if (e.target === $('editModal')) $('editModal').classList.add('hidden'); };
document.querySelectorAll('#quickChips .chip').forEach((c) => {
  c.onclick = () => { $('instructionInput').value = c.dataset.text; $('instructionInput').focus(); };
});

$('reviseBtn').onclick = async () => {
  const instruction = $('instructionInput').value.trim();
  if (!instruction) return toast('请先写下要改什么，哪怕一句话');
  const cfg = S.config?.image || {};
  if (!cfg.apiKey) return toast('请先在「设置」里填写图像接口 API Key');
  const btn = $('reviseBtn');
  btn.disabled = true;
  const st = $('reviseStatus');
  st.className = 'status-line';
  st.textContent = '正在修改（只发送当前这一张图）…';
  try {
    const { taskId } = await api('/api/revise', {
      method: 'POST',
      body: { projectId: S.project.id, assetId: S.currentAsset.id, instruction, versionFile: S.currentVersionFile, size: S.currentAsset.size },
    });
    await pollTask(taskId, {
      onProgress: (t) => { if (t.current) st.textContent = t.current; },
    });
    await openProject(S.project.id);
    const fresh = (S.project.images || []).find((i) => i.id === S.currentAsset.id);
    if (fresh) openEdit(fresh);
    st.className = 'status-line ok';
    st.textContent = '改好了，已生成新版本';
    toast('修改完成');
  } catch (e) {
    st.className = 'status-line error';
    st.textContent = '修改失败：' + e.message;
  } finally {
    btn.disabled = false;
  }
};

$('setMasterBtn').onclick = async () => {
  if (!S.currentAsset) return;
  await api('/api/master', {
    method: 'POST',
    body: { projectId: S.project.id, assetId: S.currentAsset.id, versionFile: S.currentVersionFile },
  });
  await openProject(S.project.id);
  toast('已设为产品主图，后续生成都会以它为准');
  renderGallery();
};

// 本地叠加文字：不调用 AI，不消耗 token
$('overlayBtn').onclick = async () => {
  const text = $('overlayText').value.trim();
  if (!text) return toast('先输入要叠加的文字');
  const img = $('editImage');
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const size = Math.round(canvas.width * 0.055);
  ctx.font = `700 ${size}px "PingFang SC","Microsoft YaHei",sans-serif`;
  ctx.fillStyle = '#1c2026';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(text, canvas.width * 0.07, canvas.height * 0.08);
  const dataUrl = canvas.toDataURL('image/png');
  const result = await api('/api/overlay', {
    method: 'POST',
    body: { projectId: S.project.id, assetId: S.currentAsset.id, dataUrl, text },
  });
  await openProject(S.project.id);
  const fresh = (S.project.images || []).find((i) => i.id === S.currentAsset.id);
  if (fresh) openEdit(fresh);
  toast('文字已叠加保存（本地绘制，未消耗 token）');
};

// ---------------------------------------------------------------------------
// video
// ---------------------------------------------------------------------------
function renderVideoPresets() {
  const box = $('videoPresets');
  box.innerHTML = '';
  Object.entries(S.prompts.videoPresets || {}).forEach(([key, p]) => {
    const b = document.createElement('button');
    b.className = 'vpreset' + (key === S.videoPreset ? ' active' : '');
    b.textContent = p.name;
    b.onclick = () => {
      S.videoPreset = key;
      document.querySelectorAll('.vpreset').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
    };
    box.appendChild(b);
  });
}

function refreshVideoAssets() {
  const sel = $('videoAssetSelect');
  sel.innerHTML = '';
  const imgs = (S.project?.images || []).filter((i) => !i.error);
  if (!imgs.length) {
    sel.innerHTML = '<option value="">还没有可用图片，请先生成</option>';
    return;
  }
  imgs.forEach((i) => {
    const o = document.createElement('option');
    o.value = i.file;
    o.textContent = i.name + (S.project.master?.assetId === i.id ? '（主图）' : '');
    sel.appendChild(o);
  });
}

$('videoBtn').onclick = async () => {
  const cfg = S.config?.video || {};
  if (!cfg.apiKey) return toast('请先在「设置」里填写视频接口 API Key');
  const assetFile = $('videoAssetSelect').value;
  if (!assetFile) return toast('请先选择一张图片');
  const btn = $('videoBtn');
  btn.disabled = true;
  const st = $('videoStatus');
  st.className = 'status-line';
  st.textContent = '视频生成中，通常需要 1–5 分钟…';
  try {
    const { taskId } = await api('/api/video', { method: 'POST', body: {
      projectId: S.project.id, assetFile, preset: S.videoPreset, platform: S.platform,
      instruction: $('videoInstruction').value.trim(),
    }});
    const task = await pollTask(taskId, { onProgress: (t) => { if (t.current) st.textContent = t.current; } });
    const r = task.results?.[0];
    if (r?.file?.url) {
      $('videoPreview').innerHTML = `<video src="${r.file.url}" controls autoplay muted></video>`;
    } else if (r?.file) {
      $('videoPreview').innerHTML = `<video src="${imgSrc(r.file)}" controls autoplay muted></video>`;
    }
    st.className = 'status-line ok';
    st.textContent = `视频已生成，可按「${currentPlatform().name}」规范下载上传`;
  } catch (e) {
    st.className = 'status-line error';
    st.textContent = '视频生成失败：' + e.message;
  } finally {
    btn.disabled = false;
  }
};

// ---------------------------------------------------------------------------
// settings
// ---------------------------------------------------------------------------
$('settingsBtn').onclick = () => {
  const c = S.config || {};
  $('cfgImageBase').value = c.image?.baseURL || '';
  $('cfgImageKey').value = '';
  $('cfgImageModel').value = c.image?.model || '';
  $('cfgImageMode').value = c.image?.mode || 'edit';
  $('cfgVideoBase').value = c.video?.baseURL || '';
  $('cfgVideoKey').value = '';
  $('cfgVideoModel').value = c.video?.model || '';
  $('settingsModal').classList.remove('hidden');
};
$('closeSettingsBtn').onclick = () => $('settingsModal').classList.add('hidden');
$('settingsModal').onclick = (e) => { if (e.target === $('settingsModal')) $('settingsModal').classList.add('hidden'); };

$('saveCfgBtn').onclick = async () => {
  const config = {
    image: {
      baseURL: $('cfgImageBase').value.trim(),
      apiKey: $('cfgImageKey').value.trim(),
      model: $('cfgImageModel').value.trim(),
      mode: $('cfgImageMode').value,
    },
    video: {
      baseURL: $('cfgVideoBase').value.trim(),
      apiKey: $('cfgVideoKey').value.trim(),
      model: $('cfgVideoModel').value.trim(),
    },
  };
  await api('/api/config', { method: 'POST', body: { config } });
  S.config = (await api('/api/config')).config;
  $('settingsModal').classList.add('hidden');
  toast('设置已保存到本机');
};

$('resetCfgBtn').onclick = () => {
  $('cfgImageBase').value = 'https://api.openai.com/v1';
  $('cfgImageModel').value = 'gpt-image-1';
  $('cfgVideoBase').value = 'https://api.openai.com/v1';
  $('cfgVideoModel').value = 'sora-2';
};

init();
