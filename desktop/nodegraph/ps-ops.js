'use strict';

/**
 * nodegraph/ps-ops.js — 节点图执行所需的 Photoshop ExtendScript 操作
 *
 * 每一步都通过 Photoshop 自身脚本（COM → DoJavaScriptFile）完成：
 *   - 读取当前打开文档信息并导出当前合成预览为 PNG
 *   - 在当前文档顶层/分组内追加像素图层（透明 PNG 图层 + 分层命名）
 *   - 在当前文档创建调色像素层并执行 PS 原生调色（亮度对比/色相饱和/色彩平衡/曲线/色阶）
 *   - 导出分层 PSD 副本与 JPG 成片
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const psScript = require('../ps-script');

const BLEND_NAMES = {
    normal: 'NORMAL', multiply: 'MULTIPLY', screen: 'SCREEN', overlay: 'OVERLAY',
    softlight: 'SOFTLIGHT', hardlight: 'HARDLIGHT', darken: 'DARKEN', lighten: 'LIGHTEN',
    colordodge: 'COLORDODGE', colorburn: 'COLORBURN', linearburn: 'LINEARBURN',
    lineardodge: 'LINEARDODGE', difference: 'DIFFERENCE', exclusion: 'EXCLUSION',
    hue: 'HUE', saturation: 'SATURATION', color: 'COLOR', luminosity: 'LUMINOSITY',
    passthrough: 'PASSTHROUGH', dissolve: 'DISSOLVE', subtract: 'SUBTRACT', divide: 'DIVIDE'
};

function buildCommonJs(manifest, reportPath, body) {
    return `#target photoshop
app.displayDialogs = DialogModes.NO;
var oldRuler = app.preferences.rulerUnits;
app.preferences.rulerUnits = Units.PIXELS;
var M = ${JSON.stringify(manifest || {})};
var REPORT = ${JSON.stringify(String(reportPath || ''))};
var REP = { ok: false, errors: [] };
function esc(s) { return String(s).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"').replace(/\\r/g, '').replace(/\\n/g, '\\\\n'); }
function toJson(v) {
  if (v === null || v === undefined) return 'null';
  var t = typeof v;
  if (t === 'number') return isFinite(v) ? String(v) : '0';
  if (t === 'boolean') return v ? 'true' : 'false';
  if (t === 'string') return '"' + esc(v) + '"';
  if (v instanceof Array) { var a = []; for (var i = 0; i < v.length; i++) a.push(toJson(v[i])); return '[' + a.join(',') + ']'; }
  var o = []; for (var k in v) { if (v.hasOwnProperty(k)) o.push('"' + esc(k) + '":' + toJson(v[k])); } return '{' + o.join(',') + '}';
}
function writeReport() {
  try {
    var f = File(REPORT); f.encoding = 'UTF-8'; f.open('w'); f.write(toJson(REP)); f.close();
  } catch (eJ) {}
}
function dumpLayers(container, depth) {
  var out = [];
  try {
    for (var i = 0; i < container.layers.length; i++) {
      var L = container.layers[i];
      var item = { depth: depth, name: L.name, visible: !!L.visible, opacity: L.opacity, blendMode: String(L.blendMode), type: (L.typename === 'LayerSet' ? 'group' : 'layer') };
      if (L.typename === 'ArtLayer') {
        try { item.kind = String(L.kind); } catch (eK) {}
        try { var b = L.bounds; item.bounds = [b[0].as('px'), b[1].as('px'), b[2].as('px'), b[3].as('px')]; } catch (eB) {}
      }
      out.push(item);
      if (L.typename === 'LayerSet') { var sub = dumpLayers(L, depth + 1); for (var j = 0; j < sub.length; j++) out.push(sub[j]); }
    }
  } catch (eD) {}
  return out;
}
function normOpacity(v) {
  var n = Number(v); if (isNaN(n)) return 100;
  if (n >= 0 && n <= 1) n = n * 100;
  if (n < 0) n = 0; if (n > 100) n = 100;
  return n;
}
function activeDoc() {
  if (!app.documents.length) throw new Error('Photoshop 当前没有打开的文档');
  var d = app.activeDocument;
  if (!d) throw new Error('Photoshop 当前没有活动文档');
  return d;
}
function saveJsonInfo(doc, extra) {
  var o = extra || {};
  try {
    o.docId = doc.id;
    o.docName = doc.name;
    o.width = Math.round(Number(doc.width.as('px')));
    o.height = Math.round(Number(doc.height.as('px')));
    o.resolution = Number(doc.resolution);
    o.mode = String(doc.mode);
    o.bits = String(doc.bitsPerChannel);
    o.saved = !!doc.saved;
    try { o.filePath = String(doc.fullName.fsName); } catch (eP) { o.filePath = ''; }
    o.layerCount = doc.layers.length;
  } catch (eI) {}
  return o;
}
try {
${body}
} catch (err) {
  REP.errors.push(String(err && err.message ? err.message : err) + (err && err.line ? ' (line ' + err.line + ')' : ''));
  REP.ok = false;
}
try { app.preferences.rulerUnits = oldRuler; } catch (eR) {}
writeReport();
`;
}

async function runJsx(manifest, body, timeoutMs) {
    const tmpDir = path.join(os.tmpdir(), 'aurora-nodegraph-jsx');
    fs.mkdirSync(tmpDir, { recursive: true });
    const tag = Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    const jsxPath = path.join(tmpDir, 'ng_' + tag + '.jsx');
    const reportPath = path.join(tmpDir, 'ng_' + tag + '.json');
    const jsx = buildCommonJs(manifest, reportPath, body);
    fs.writeFileSync(jsxPath, '\uFEFF' + jsx, 'utf8');
    try {
        await psScript.runExtendScriptFile(jsxPath, timeoutMs || 180000);
        let rep = null;
        try { rep = JSON.parse(fs.readFileSync(reportPath, 'utf8').replace(/^\uFEFF/, '')); } catch (_) { rep = null; }
        if (!rep) throw new Error('Photoshop 未返回执行报告');
        if (!rep.ok) throw new Error((rep.errors && rep.errors.join('; ')) || 'Photoshop 脚本执行失败');
        return rep;
    } finally {
        try { fs.rmSync(jsxPath, { force: true }); } catch (_) {}
        try { fs.rmSync(reportPath, { force: true }); } catch (_) {}
    }
}

/** 读取当前 PS 文档信息，并把当前可见合成导出为 PNG（供识图/蒙版/生成/回贴计算） */
async function captureActiveDoc(pngPath) {
    const out = path.resolve(pngPath);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const body = `  var doc = activeDoc();
  REP.info = saveJsonInfo(doc, {});
  var tmp = doc.duplicate('__aurora_ng_export', true);
  try {
    tmp.flatten();
    var opt = new PNGSaveOptions();
    opt.compression = 3;
    opt.interlaced = false;
    tmp.saveAs(File(${JSON.stringify(out)}), opt, true, Extension.LOWERCASE);
  } finally {
    try { tmp.close(SaveOptions.DONOTSAVECHANGES); } catch (eC) {}
    try { app.activeDocument = doc; } catch (eA) {}
  }
  if (!File(${JSON.stringify(out)}).exists) throw new Error('导出当前文档合成预览失败');
  REP.ok = true;
  REP.info.pngPath = ${JSON.stringify(out)};
  REP.info.layers = dumpLayers(doc, 0);
`;
    return runJsx({}, body, 180000);
}

/** 在当前文档追加分组/像素图层（按 specs 顺序由下到上依次置顶追加） */
async function appendLayers(specs) {
    const body = `  var doc = activeDoc();
  var specs = M.specs || [];
  var addedGroups = [];
  function findContainer(name) {
    if (!name) return doc;
    for (var i = 0; i < doc.layerSets.length; i++) if (doc.layerSets[i].name === name) return doc.layerSets[i];
    return null;
  }
  function hideLayer(doc2, layer) {
    // 规避 PS 在隐藏当前活动层时自动切换活动层导致隐藏失效的问题
    try { doc2.activeLayer = layer; } catch (eA1) {}
    for (var t = 0; t < 3; t++) {
      try { layer.visible = false; } catch (eV) {}
      try { if (layer.visible === false) break; } catch (eChk) {}
    }
    // 把活动层切回可见层顶层，避免保存时 PS 自动恢复当前层可见
    for (var k = 0; k < doc2.layers.length; k++) {
      try { if (doc2.layers[k].visible !== false) { doc2.activeLayer = doc2.layers[k]; break; } } catch (eAct) {}
    }
  }
  for (var si = 0; si < specs.length; si++) {
    var sp = specs[si];
    if (sp.type === 'group') {
      var grp = doc.layerSets.add();
      try { grp.name = String(sp.name || '节点图').substr(0, 180); } catch (eGn) {}
      try { grp.move(doc, ElementPlacement.PLACEATBEGINNING); } catch (eGm) {}
      addedGroups.push(grp.name);
      var kids = sp.children || [];
      for (var ki = 0; ki < kids.length; ki++) {
        var ch = kids[ki];
        var f = File(ch.filePath);
        if (!f.exists) { REP.errors.push('图层文件不存在: ' + ch.filePath); continue; }
        var src = null;
        try { src = app.open(f); } catch (eOp) { REP.errors.push('无法打开图层源: ' + ch.filePath); continue; }
        var layer = null;
        try {
          src.activeLayer.duplicate(doc, ElementPlacement.PLACEATBEGINNING);
          app.activeDocument = doc;
          layer = doc.layers[0];
        } catch (eDup) { REP.errors.push('复制图层失败: ' + ch.name); }
        try { src.close(SaveOptions.DONOTSAVECHANGES); } catch (eCl) {}
        app.activeDocument = doc;
        if (!layer) continue;
        try { layer.name = String(ch.name || '图层').substr(0, 180); } catch (eNm) {}
        try { layer.move(grp, ElementPlacement.INSIDE); } catch (eMv) {}
        try {
          var b = layer.bounds;
          var dx = Number(ch.x || 0) - b[0].as('px');
          var dy = Number(ch.y || 0) - b[1].as('px');
          if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) layer.translate(dx, dy);
        } catch (ePos) { REP.errors.push('定位失败: ' + ch.name + ' (' + ePos.message + ')'); }
        try { layer.opacity = normOpacity(ch.opacity); } catch (eO) {}
        try { layer.blendMode = BlendMode[M.blendNames[String(ch.blendMode || 'normal').toLowerCase()] || 'NORMAL']; } catch (eBl) {}
        if (ch.visible === false) hideLayer(doc, layer);
      }
      if (sp.visible === false) hideLayer(doc, grp);
    } else {
      var f2 = File(sp.filePath);
      if (!f2.exists) { REP.errors.push('图层文件不存在: ' + sp.filePath); continue; }
      var src2 = null;
      try { src2 = app.open(f2); } catch (eOp2) { REP.errors.push('无法打开图层源: ' + sp.filePath); continue; }
      var layer2 = null;
      try {
        src2.activeLayer.duplicate(doc, ElementPlacement.PLACEATBEGINNING);
        app.activeDocument = doc;
        layer2 = doc.layers[0];
      } catch (eDup2) { REP.errors.push('复制图层失败: ' + sp.name); }
      try { src2.close(SaveOptions.DONOTSAVECHANGES); } catch (eCl2) {}
      app.activeDocument = doc;
      if (layer2) {
        try { layer2.name = String(sp.name || '图层').substr(0, 180); } catch (eNm2) {}
        try {
          var b2 = layer2.bounds;
          var dx2 = Number(sp.x || 0) - b2[0].as('px');
          var dy2 = Number(sp.y || 0) - b2[1].as('px');
          if (Math.abs(dx2) > 0.01 || Math.abs(dy2) > 0.01) layer2.translate(dx2, dy2);
        } catch (ePos2) {}
        try { layer2.opacity = normOpacity(sp.opacity); } catch (eO2) {}
        try { layer2.blendMode = BlendMode[M.blendNames[String(sp.blendMode || 'normal').toLowerCase()] || 'NORMAL']; } catch (eBl2) {}
        if (sp.visible === false) hideLayer(doc, layer2);
      }
    }
  }
  // 活动层回到可见像素层（避免停在分组上导致后续调色/paste 误入分组）
  function pickVisibleArt(container, depth) {
    if (!container || depth > 4) return null;
    for (var ai = 0; ai < container.layers.length; ai++) {
      var L0 = container.layers[ai];
      try { if (L0.visible === false) continue; } catch (eV0) {}
      if (L0.typename === 'LayerSet') {
        var inner = pickVisibleArt(L0, depth + 1);
        if (inner) return inner;
      } else {
        return L0;
      }
    }
    return null;
  }
  var activePick = pickVisibleArt(doc, 0);
  if (activePick) { try { doc.activeLayer = activePick; } catch (eAl) {} }
  REP.ok = true;
  REP.layers = dumpLayers(doc, 0);
`;
    return runJsx({ specs: specs || [], blendNames: BLEND_NAMES }, body, 180000);
}

/** 在当前文档创建调色像素层，并用 PS 原生调色方法调整（由下到上追加到顶层） */
async function applyGradeLayer(options) {
    const o = options || {};
    const controls = o.controls || {};
    const body = `  var doc = activeDoc();
  var C = M.controls || {};
  REP.applied = [];
  // 复制当前可见合成为新图层（保持源图层不变，可随时显隐对比）
  doc.selection.selectAll();
  doc.selection.copy(true);
  var pasted = doc.paste();
  try { doc.selection.deselect(); } catch (eDs) {}
  app.activeDocument = doc;
  var layer = pasted || doc.layers[0];
  try { layer.move(doc, ElementPlacement.PLACEATBEGINNING); } catch (eM) {}
  try { layer.name = String(M.name || '调色').substr(0, 180); } catch (eN) {}
  function num(v, def) { var n = Number(v); return isFinite(n) ? n : def; }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  // 1) 色阶
  if (C.levels && typeof C.levels === 'object') {
    try {
      layer.adjustLevels(num(C.levels.inMin, 0), num(C.levels.inMax, 255), num(C.levels.gamma, 1), num(C.levels.outMin, 0), num(C.levels.outMax, 255));
      REP.applied.push('levels');
    } catch (eV) { REP.errors.push('色阶失败: ' + eV.message); }
  }
  // 2) 曲线
  if (C.curves && C.curves.length) {
    try {
      var pts = [];
      for (var i = 0; i < C.curves.length; i++) pts.push([num(C.curves[i][0], 0), num(C.curves[i][1], 0)]);
      layer.adjustCurves(pts);
      REP.applied.push('curves');
    } catch (eC) { REP.errors.push('曲线失败: ' + eC.message); }
  }
  // 3) 亮度/对比度
  if (C.brightness !== undefined || C.contrast !== undefined) {
    try {
      layer.adjustBrightnessContrast(clamp(num(C.brightness, 0), -150, 150), clamp(num(C.contrast, 0), -100, 100));
      REP.applied.push('brightnessContrast');
    } catch (eB) { REP.errors.push('亮度对比失败: ' + eB.message); }
  }
  // 4) 色相/饱和度
  if (C.hue !== undefined || C.saturation !== undefined) {
    try {
      var light = C.lightness !== undefined ? num(C.lightness, 0) : (C.exposure !== undefined ? clamp(num(C.exposure, 0) * 8, -40, 40) : 0);
      layer.adjustHueSaturation(clamp(num(C.hue, 0), -180, 180), clamp(num(C.saturation, 0), -100, 100), clamp(light, -100, 100));
      REP.applied.push('hueSaturation');
    } catch (eH) { REP.errors.push('色相饱和度失败: ' + eH.message); }
  }
  // 5) 色彩平衡（冷暖/色调）
  if (C.colorBalance) {
    try {
      var cb = C.colorBalance;
      var sh = cb.shadows || [0, 0, 0], md = cb.midtones || [0, 0, 0], hl = cb.highlights || [0, 0, 0];
      layer.adjustColorBalance([num(sh[0],0), num(sh[1],0), num(sh[2],0)], [num(md[0],0), num(md[1],0), num(md[2],0)], [num(hl[0],0), num(hl[1],0), num(hl[2],0)], true);
      REP.applied.push('colorBalance');
    } catch (eCB) { REP.errors.push('色彩平衡失败: ' + eCB.message); }
  }
  try { doc.activeLayer = layer; } catch (eA) {}
  REP.ok = true;
  REP.layerName = layer.name;
  REP.layers = dumpLayers(doc, 0);
  REP.info = saveJsonInfo(doc, {});
`;
    return runJsx({ controls, name: o.name || '调色' }, body, 180000);
}

/** 导出分层 PSD 副本 + JPG 成片（不改变原文档的保存路径与内容） */
async function exportCopies(options) {
    const o = options || {};
    const psdPath = path.resolve(o.psdPath);
    const jpgPath = path.resolve(o.jpgPath);
    fs.mkdirSync(path.dirname(psdPath), { recursive: true });
    fs.mkdirSync(path.dirname(jpgPath), { recursive: true });
    const body = `  var doc = activeDoc();
  REP.info = saveJsonInfo(doc, {});
  // 1) 分层 PSD 副本
  var d1 = doc.duplicate('__aurora_ng_psd', false);
  try {
    var po = new PhotoshopSaveOptions();
    po.layers = true;
    po.embedColorProfile = true;
    po.annotations = false;
    po.alphaChannels = true;
    d1.saveAs(File(${JSON.stringify(psdPath)}), po, true, Extension.LOWERCASE);
    REP.psdPath = ${JSON.stringify(psdPath)};
  } finally {
    try { d1.close(SaveOptions.DONOTSAVECHANGES); } catch (e1) {}
    try { app.activeDocument = doc; } catch (eA1) {}
  }
  // 2) 成片 JPG（合并可见层）
  var d2 = doc.duplicate('__aurora_ng_jpg', true);
  try {
    d2.flatten();
    try { if (d2.mode === DocumentMode.CMYK) d2.changeMode(ChangeMode.RGB); } catch (eM) {}
    var jo = new JPEGSaveOptions();
    jo.quality = 12;
    jo.embedColorProfile = true;
    jo.formatOptions = FormatOptions.STANDARDBASELINE;
    d2.saveAs(File(${JSON.stringify(jpgPath)}), jo, true, Extension.LOWERCASE);
    REP.jpgPath = ${JSON.stringify(jpgPath)};
  } finally {
    try { d2.close(SaveOptions.DONOTSAVECHANGES); } catch (e2) {}
    try { app.activeDocument = doc; } catch (eA2) {}
  }
  REP.ok = true;
  REP.layers = dumpLayers(doc, 0);
`;
    return runJsx({}, body, 240000);
}

module.exports = { captureActiveDoc, appendLayers, applyGradeLayer, exportCopies, runJsx, BLEND_NAMES };
