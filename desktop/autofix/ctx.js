'use strict';

/**
 * autofix/ctx.js — 自动修图核心的宿主适配层
 *
 * 将插件自有的渠道配置（huanmeng_config.settings）与生图模块接入橙子AI自动修图核心；
 * PSD 装配改为产出标准图层包，再交由 Photoshop 桥接端建层导出（不依赖第三方 PSD 库）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { PNG } = require('pngjs');

let services = {
  getSettings: () => ({}),
  emit: () => {},
  buildPsdFromLayerPack: async () => ({ ok: false, error: 'Photoshop 桥接未就绪' })
};

const ctx = {
  config: {
    provider: 'google',
    providers: {},
    forge: { url: '' },
    gen: { genTimeout: 600 },
    autofix: { retry: 2, fuseAfter: 5, det: {} },
    chatProviders: {}
  },
  PROVIDERS: {},
  dlog(msg) { ctx._emitLog(mapLogLevel(msg), String(msg)); },
  olog(msg, level) { ctx._emitLog(level || 'info', String(msg)); },
  broadcast(channel, payload) { ctx._emitBroadcast(channel, payload); },
  cleanKey(key) { return String(key || '').replace(/\s+/g, ''); },
  keyIssue(key, label) { return key ? '' : ('未配置「' + (label || '渠道') + '」的 Key'); },
  cleanModelText(text) {
    let t = String(text || '').trim();
    const m = t.match(/```[a-zA-Z]*\s*\n?([\s\S]*?)```/);
    if (m) t = m[1].trim();
    return t;
  },
  chatResolveDet(det) {
    const wantProv = (det && det.provider) || (ctx.config.autofix && ctx.config.autofix.det && ctx.config.autofix.det.provider) || '';
    let prov = wantProv;
    if (!prov) {
      const keys = Object.keys(ctx.config.chatProviders || {});
      prov = keys.find((k) => {
        const cp = ctx.config.chatProviders[k];
        return cp && cp.base && cp.key;
      }) || keys[0] || '';
    }
    const cp = ctx.config.chatProviders && ctx.config.chatProviders[prov];
    if (!cp || !cp.base || !cp.key) {
      const label = (cp && cp.label) || prov || '识图渠道';
      return { err: '识图渠道「' + label + '」未配置地址/Key（请在插件渠道设置中配置一个支持识图的渠道）' };
    }
    return {
      prov,
      label: cp.label || prov,
      base: String(cp.base).replace(/\/+$/, ''),
      key: cp.key,
      model: (det && det.model) || cp.model || 'gemini-3.1-flash-lite'
    };
  },
  async generateOne(params) {
    try {
      if (!params || params.forge) return { ok: false, error: 'Forge 渠道未接入，请使用插件渠道工序' };
      const settings = services.getSettings() || {};
      let Core = null;
      let ImageGen = null;
      try {
        Core = require('../renderer/lib/core.js');
        ImageGen = require('../renderer/lib/image-generate.js');
      } catch (modErr) {
        return { ok: false, error: '插件生图模块加载失败：' + (modErr && modErr.message ? modErr.message : modErr) };
      }
      if (Core && typeof Core.configure === 'function') Core.configure({ settings });
      const prov = String(params.provider || '').toLowerCase();
      const rawModel = String(params.model || '').trim();
      // 未指定模型时直接用插件当前选择的渠道模型；指定时按「渠道/模型」拼接
      let modelValue = rawModel ? (rawModel.indexOf('/') >= 0 ? rawModel : ((prov || ctx.config.provider || '') + '/' + rawModel)) : (settings.imgModel || settings.imageModel || '');
      const res = await ImageGen.generateImages({
        prompt: params.prompt,
        provider: prov || undefined,
        model: modelValue || undefined,
        imageBase64: params.inputImage,
        imageResolution: params.size || '2K',
        aspectRatio: params.ratio || 'auto',
        count: 1,
        settings,
        applySystemPrompt: false
      });
      if (!res || !res.success || !res.images || !res.images.length) {
        return { ok: false, error: (res && res.error) || '生成渠道未返回图像' };
      }
      const dataUrl = res.images[0].dataUrl || res.images[0].sourceUrl || '';
      const m = /^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/.exec(dataUrl);
      if (!m) return { ok: false, error: '生成结果不是可写入的图片数据' };
      const ext = /jpe?g/i.test(m[1]) ? 'jpg' : (m[1] === 'png' ? 'png' : (m[1] === 'webp' ? 'webp' : 'png'));
      const dir = path.join(os.tmpdir(), 'aurora-autofix');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'gen-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.' + ext);
      fs.writeFileSync(file, Buffer.from(m[2], 'base64'));
      return { ok: true, file };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  },
  forgeLoadPresets() { return []; },
  assertTopmost() {},
  _emitLog(level, msg) {
    try { services.emit({ type: 'log', level: level || 'info', message: String(msg || '') }); } catch (_) {}
  },
  _emitBroadcast(channel, payload) {
    try {
      if (channel === 'autofix-progress') services.emit({ type: 'progress', payload: payload || {} });
      else services.emit({ type: 'event', channel, payload: payload || {} });
    } catch (_) {}
  }
};

function mapLogLevel(msg) {
  const s = String(msg || '');
  if (/✗|失败|错误|err/i.test(s)) return 'err';
  if (/✓|完成|成功/i.test(s)) return 'ok';
  return 'info';
}

function buildConfigFromSettings(settings) {
  const s = settings || {};
  const normBase = (v, fallback) => String(v || fallback || '').replace(/\/+$/, '');
  const providers = {};
  const chatProviders = {};

  const googleKey = String(s.googleApiKey || '').trim();
  const grsKey = String(s.imgApiKey || s.chatApiKey || s.grsKey || '').trim();
  const momoKey = String(s.momoApiKey || '').trim();
  const newApiKey = String(s.newApiKey || '').trim();
  const vertexKey = String(s.vertexApiKey || '').trim();
  const grsBase = s.grsRegion === 'domestic' ? (s.grsChinaBaseUrl || 'https://grsai.dakka.com.cn') : (s.grsDefaultBaseUrl || 'https://grsaiapi.com');

  providers.google = { label: 'Google AI Studio', base: normBase(s.googleBaseUrl, 'https://generativelanguage.googleapis.com'), key: googleKey };
  providers.grs = { label: 'GRS', base: normBase(grsBase), key: grsKey };
  providers.momo = { label: 'Momo', base: normBase(s.momoApiUrl, 'https://api.momoapi.icu'), key: momoKey };
  providers.newapi = { label: 'New API', base: normBase(s.newApiUrl, 'https://api.momoapi.icu'), key: newApiKey };
  providers['vertex-ai'] = { label: 'Vertex AI', base: normBase(s.vertexBaseUrl, 'https://aiplatform.googleapis.com'), key: vertexKey };
  providers['google-flow'] = { label: 'Google Flow（插件内置）', base: normBase(s.googleFlowBaseUrl, 'http://127.0.0.1:18765'), key: 'local' };

  const chatModelRaw = String(s.chatModel || '');
  const stripPrefix = (m) => String(m || '').replace(/^[a-zA-Z0-9_-]+\//, '');
  const chatModelName = stripPrefix(chatModelRaw) || s.googleChatModel || s.grsChatModel || 'gemini-3.8-flash';
  if (googleKey) chatProviders.google = { label: 'Google AI Studio', base: providers.google.base, key: googleKey, model: chatModelName };
  if (grsKey) chatProviders.grs = { label: 'GRS', base: providers.grs.base, key: grsKey, model: chatModelName };
  if (momoKey) chatProviders.momo = { label: 'Momo', base: providers.momo.base, key: momoKey, model: chatModelName };
  if (newApiKey) chatProviders.newapi = { label: 'New API', base: providers.newapi.base, key: newApiKey, model: chatModelName };

  // 默认生图渠道：按插件设置里的 imgModel 前缀解析，其次 activeChannel
  let defaultProvider = '';
  const imgModel = String(s.imgModel || s.imageModel || '');
  const slash = imgModel.indexOf('/');
  if (slash > 0) defaultProvider = imgModel.slice(0, slash).toLowerCase();
  if (defaultProvider === 'flow') defaultProvider = 'google-flow';
  if (defaultProvider === 'aistudio' || defaultProvider === 'google-ai-studio') defaultProvider = 'google';
  if (!defaultProvider || !providers[defaultProvider]) {
    const ac = String(s.activeChannel || '').toLowerCase();
    if (ac && providers[ac]) defaultProvider = ac;
  }
  if (!defaultProvider || !providers[defaultProvider]) {
    defaultProvider = Object.keys(providers).find((k) => providers[k].key && k !== 'google-flow') || 'google';
  }
  if (!providers[defaultProvider]) defaultProvider = 'google';

  const cfg = ctx.config;
  cfg.provider = defaultProvider;
  cfg.providers = providers;
  cfg.forge = { url: '' };
  cfg.gen = Object.assign({}, cfg.gen, { genTimeout: Number(s.autofixTimeout) || 600 });
  const detProv = (chatProviders.google && 'google') || (chatProviders.newapi && 'newapi') || (chatProviders.momo && 'momo') || (chatProviders.grs && 'grs') || '';
  const prevDet = (cfg.autofix && cfg.autofix.det) || {};
  cfg.autofix = Object.assign({}, cfg.autofix, {
    recipes: [],
    last: null,
    retry: 2,
    fuseAfter: 5,
    det: { provider: prevDet.provider || detProv, model: prevDet.model || '' }
  });
  cfg.chatProviders = chatProviders;

  ctx.PROVIDERS = {};
  for (const k of Object.keys(providers)) ctx.PROVIDERS[k] = { label: providers[k].label, base: providers[k].base };
  return cfg;
}

const DEFAULT_STEPS = [
  { part: 'full', label: '整体质感提升', prompt: '对整张照片做专业商业修图：统一影调与色彩，优化曝光与对比，去除噪点与杂乱，保持人物身份、五官比例、构图与场景不变，输出自然真实的高清成片。', n: 1, pad: 30, tier: '2K' },
  { part: 'face', label: '面部精修', prompt: '只对面部进行专业人像精修：细腻磨皮保留皮肤纹理，淡化瑕疵、均匀肤色，优化眼神光与面部光影，五官比例与人物身份保持不变，输出自然真实。', n: 1, pad: 30, tier: '2K' }
];

function configure(opts) {
  if (opts && typeof opts.getSettings === 'function') services.getSettings = opts.getSettings;
  if (opts && typeof opts.emit === 'function') services.emit = opts.emit;
  if (opts && typeof opts.buildPsdFromLayerPack === 'function') services.buildPsdFromLayerPack = opts.buildPsdFromLayerPack;
  buildConfigFromSettings(services.getSettings());
  return ctx;
}

function refreshConfig(settings) {
  return buildConfigFromSettings(settings);
}

/* ---------------- 图层包 → Photoshop PSD ---------------- */

function binToPng(bin, pngPath) {
  const buf = fs.readFileSync(bin.f);
  const w = Number(bin.w) || 1;
  const h = Number(bin.h) || 1;
  const png = new PNG({ width: w, height: h });
  const len = Math.min(buf.length, w * h * 4);
  Buffer.from(png.data.buffer).set(buf.subarray(0, len));
  fs.mkdirSync(path.dirname(pngPath), { recursive: true });
  fs.writeFileSync(pngPath, PNG.sync.write(png));
}

function buildPackNodes(children, packDir, seqRef) {
  const out = [];
  for (const ch of (children || [])) {
    if (!ch) continue;
    const name = String(ch.name || ('layer' + (seqRef.n + 1))).slice(0, 120);
    if (Array.isArray(ch.children)) {
      out.push({
        type: 'group',
        name,
        visible: !ch.hidden,
        opacity: 1,
        blendMode: 'passThrough',
        children: buildPackNodes(ch.children, packDir, seqRef)
      });
    } else if (ch.bin) {
      seqRef.n += 1;
      const safeName = name.replace(/[\\/:*?"<>|]/g, '_');
      const rel = 'layers/' + String(seqRef.n).padStart(2, '0') + '_' + safeName + '.png';
      const abs = path.join(packDir, rel);
      binToPng(ch.bin, abs);
      out.push({
        type: 'layer',
        name,
        file: rel,
        x: Number(ch.left != null ? ch.left : (ch.x || 0)),
        y: Number(ch.top != null ? ch.top : (ch.y || 0)),
        visible: !ch.hidden,
        opacity: Number(ch.opacity != null ? ch.opacity : 1),
        blendMode: ch.blendMode || 'normal'
      });
    }
  }
  return out;
}

async function buildPsdFromManifest(manifest) {
  if (!manifest || !manifest.out) throw new Error('缺少 PSD 输出路径');
  const outPsd = String(manifest.out);
  const base = path.basename(outPsd, path.extname(outPsd));
  const packDir = path.join(path.dirname(outPsd), '.layerpack-' + base + '-' + Date.now());
  fs.mkdirSync(packDir, { recursive: true });
  const seqRef = { n: 0 };
  const layers = buildPackNodes(manifest.children || [], packDir, seqRef);
  // 原图/盖印链之外，补一张隐藏的合并预览层（不参与可见合成，保持候选层默认隐藏规范）
  const pack = {
    name: base,
    width: manifest.width,
    height: manifest.height,
    resolution: 72,
    stackOrder: 'bottom-up',
    layers
  };
  fs.writeFileSync(path.join(packDir, 'layer_pack.json'), JSON.stringify(pack, null, 2), 'utf8');
  try {
    const res = await services.buildPsdFromLayerPack(packDir, outPsd);
    if (!res || res.ok === false) throw new Error((res && res.error) || 'Photoshop 导出 PSD 失败');
    return res;
  } finally {
    if (!services.keepLayerPack) {
      try { fs.rmSync(packDir, { recursive: true, force: true }); } catch (_) {}
    }
  }
}

ctx.buildPsdFromManifest = buildPsdFromManifest;

module.exports = ctx;
module.exports.configure = configure;
module.exports.refreshConfig = refreshConfig;
module.exports.buildConfigFromSettings = buildConfigFromSettings;
module.exports.DEFAULT_STEPS = DEFAULT_STEPS;
