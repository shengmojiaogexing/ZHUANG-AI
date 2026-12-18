'use strict';

/**
 * ps-script.js — 通过 Photoshop 自身 ExtendScript DOM 建层并导出 PSD（Windows COM）
 *
 * 与 UXP 桥接共用同一份 layer_pack manifest；当 UXP 面板未连接时作为可靠回退。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const BLEND_ES_NAMES = {
    normal: 'NORMAL',
    passthrough: 'PASSTHROUGH',
    multiply: 'MULTIPLY',
    screen: 'SCREEN',
    overlay: 'OVERLAY',
    softlight: 'SOFTLIGHT',
    hardlight: 'HARDLIGHT',
    darken: 'DARKEN',
    lighten: 'LIGHTEN',
    colordodge: 'COLORDODGE',
    colorburn: 'COLORBURN',
    linearburn: 'LINEARBURN',
    lineardodge: 'LINEARDODGE',
    difference: 'DIFFERENCE',
    exclusion: 'EXCLUSION',
    hue: 'HUE',
    saturation: 'SATURATION',
    color: 'COLOR',
    luminosity: 'LUMINOSITY',
    vividlight: 'VIVIDLIGHT',
    linearlight: 'LINEARLIGHT',
    pinlight: 'PINLIGHT',
    hardmix: 'HARDMIX',
    darkercolor: 'DARKERCOLOR',
    lightercolor: 'LIGHTERCOLOR',
    dissolve: 'DISSOLVE',
    subtract: 'SUBTRACT',
    divide: 'DIVIDE'
};

function buildJsx(manifest, outPath, reportPath) {
    const manifestJson = JSON.stringify(manifest);
    return `#target photoshop
app.displayDialogs = DialogModes.NO;
var oldRuler = app.preferences.rulerUnits;
app.preferences.rulerUnits = Units.PIXELS;
var manifest = ${manifestJson};
var outPath = ${JSON.stringify(String(outPath))};
var reportPath = ${JSON.stringify(String(reportPath))};
var report = { ok: false, layers: [], errors: [], layerCount: 0, groupCount: 0 };
var hiddenTargets = [];
var BLEND_NAMES = ${JSON.stringify(BLEND_ES_NAMES)};

function normOpacity(v) {
  var n = Number(v);
  if (isNaN(n)) return 100;
  if (n > 0 && n <= 1) n = n * 100;
  if (n < 0) n = 0;
  if (n > 100) n = 100;
  return n;
}
function blendName(mode) {
  var k = String(mode || 'normal').replace(/[\\s_-]+/g, '').toLowerCase();
  return BLEND_NAMES[k] || 'NORMAL';
}
function addLeaf(doc, node, parentGroup) {
  var file = File(node.filePath);
  if (!file.exists) { report.errors.push('文件不存在: ' + node.filePath); return null; }
  var src = null;
  try { src = app.open(file); }
  catch (eOpen) { report.errors.push('无法打开: ' + node.filePath + ' (' + eOpen.message + ')'); return null; }
  var layer = null;
  try {
    src.activeLayer.duplicate(doc, ElementPlacement.PLACEATBEGINNING);
    app.activeDocument = doc;
    layer = doc.layers[0];
  } catch (eDup) { report.errors.push('复制图层失败: ' + node.name + ' (' + eDup.message + ')'); }
  try { src.close(SaveOptions.DONOTSAVECHANGES); } catch (eClose) {}
  app.activeDocument = doc;
  if (!layer) return null;
  try { layer.name = String(node.name || '图层').substr(0, 180); } catch (eName) {}
  if (parentGroup) {
    try { layer.move(parentGroup, ElementPlacement.INSIDE); }
    catch (eMove) { report.errors.push('移入分组失败: ' + node.name + ' (' + eMove.message + ')'); }
  }
  try {
    var b = layer.bounds;
    var dx = Number(node.x || 0) - b[0].as('px');
    var dy = Number(node.y || 0) - b[1].as('px');
    if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) layer.translate(dx, dy);
  } catch (ePos) { report.errors.push('定位失败: ' + node.name + ' (' + ePos.message + ')'); }
  try { layer.opacity = normOpacity(node.opacity); } catch (eOp) {}
  try { layer.blendMode = BlendMode[blendName(node.blendMode)]; } catch (eBlend) {}
  if (node.visible === false) hiddenTargets.push(layer);
  report.layerCount++;
  return layer;
}
function addNode(doc, node, parentGroup) {
  if (!node) return null;
  var isGroup = node.type === 'group' || (node.children && node.children.length !== undefined);
  if (isGroup) {
    var grp = null;
    try { grp = parentGroup ? parentGroup.layerSets.add() : doc.layerSets.add(); }
    catch (eGrp) { report.errors.push('创建分组失败: ' + node.name); return null; }
    try { grp.name = String(node.name || '图层组').substr(0, 180); } catch (eGn) {}
    report.groupCount++;
    var kids = node.children || [];
    for (var i = 0; i < kids.length; i++) addNode(doc, kids[i], grp);
    try { grp.opacity = normOpacity(node.opacity); } catch (eGop) {}
    try { grp.blendMode = BlendMode.PASSTHROUGH; } catch (eGbm) {}
    if (node.visible === false) hiddenTargets.push(grp);
    return grp;
  }
  return addLeaf(doc, node, parentGroup);
}
function applyProps(container, nodesBottomUp) {
  var nodes = nodesBottomUp || [];
  var n = nodes.length;
  if (!n) return;
  // 按 manifest 自下而上逐项在真实文档中查找同名图层并写入属性
  for (var k = 0; k < n; k++) {
    var node = nodes[k];
    if (!node) continue;
    var layer = null;
    try {
      for (var i = 0; i < container.layers.length; i++) {
        if (container.layers[i].name === String(node.name || '').substr(0, 180)) { layer = container.layers[i]; break; }
      }
    } catch (eFind) {}
    if (!layer) {
      try {
        var idx = n - 1 - k;
        if (container.layers.length > idx) layer = container.layers[idx];
      } catch (eIdx) {}
    }
    if (!layer) { report.errors.push('找不到待写入属性的图层: ' + node.name); continue; }
    try { layer.opacity = normOpacity(node.opacity); } catch (eOp) {}
    if (node.children && node.children.length !== undefined) {
      try { layer.blendMode = BlendMode.PASSTHROUGH; } catch (eGbm) {}
      applyProps(layer, node.children);
    } else {
      try { layer.blendMode = BlendMode[blendName(node.blendMode)]; } catch (eBlend) {}
    }
    if (node.visible === false) {
      for (var attempt = 0; attempt < 3; attempt++) {
        try { doc.activeLayer = layer; } catch (eAct) {}
        try { doc.activeLayer.visible = false; } catch (eVis) {}
        try { if (container.layers[container.layers.length - 1] && layer.visible === false) break; } catch (eChk) {}
      }
      try { if (layer.visible !== false) report.errors.push('隐藏图层未生效: ' + node.name); } catch (eChk2) {}
    }
  }
}
function snap(container) {
  var out = [];
  for (var i = 0; i < container.layers.length; i++) {
    var L = container.layers[i];
    out.push(L.name + '=' + (L.visible ? '1' : '0'));
    if (L.typename === 'LayerSet') out = out.concat(snap(L));
  }
  return out;
}
function dumpLayers(container, depth) {
  var out = [];
  for (var i = 0; i < container.layers.length; i++) {
    var L = container.layers[i];
    var item = {
      depth: depth,
      name: L.name,
      visible: L.visible,
      opacity: L.opacity,
      blendMode: String(L.blendMode),
      type: (L.typename === 'LayerSet' ? 'group' : 'layer')
    };
    if (L.typename === 'ArtLayer') {
      try {
        var b = L.bounds;
        item.bounds = [b[0].as('px'), b[1].as('px'), b[2].as('px'), b[3].as('px')];
      } catch (eB) {}
    }
    out.push(item);
    if (L.typename === 'LayerSet') {
      var sub = dumpLayers(L, depth + 1);
      for (var j = 0; j < sub.length; j++) out.push(sub[j]);
    }
  }
  return out;
}
function esc(s) {
  return String(s).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"').replace(/\\r/g, '').replace(/\\n/g, '\\\\n');
}
function toJson(v) {
  if (v === null || v === undefined) return 'null';
  var t = typeof v;
  if (t === 'number') return isFinite(v) ? String(v) : '0';
  if (t === 'boolean') return v ? 'true' : 'false';
  if (t === 'string') return '"' + esc(v) + '"';
  if (v instanceof Array) {
    var a = [];
    for (var i = 0; i < v.length; i++) a.push(toJson(v[i]));
    return '[' + a.join(',') + ']';
  }
  var o = [];
  for (var k in v) {
    if (v.hasOwnProperty(k)) o.push('"' + esc(k) + '":' + toJson(v[k]));
  }
  return '{' + o.join(',') + '}';
}
try {
  var W = Math.round(Number(manifest.width) || 0);
  var H = Math.round(Number(manifest.height) || 0);
  if (!W || !H) throw new Error('manifest 缺少画布尺寸');
  var res = Number(manifest.resolution) > 0 ? Number(manifest.resolution) : 72;
  var doc = app.documents.add(W, H, res, String(manifest.name || '图层包'), NewDocumentMode.RGB, DocumentFill.TRANSPARENT);
  report.docName = doc.name;
  var nodes = manifest.layers || [];
  for (var n = 0; n < nodes.length; n++) addNode(doc, nodes[n], null);
  // 先移除新建文档自带的空白占位图层（放在写入可见性之前，避免 Photoshop 自动展开当前隐藏层）
  try {
    for (var li = doc.artLayers.length - 1; li >= 0; li--) {
      var L0 = doc.artLayers[li];
      if (L0.name === '图层 1' || L0.name === 'Layer 1') {
        var bb = L0.bounds;
        if (bb[2].as('px') - bb[0].as('px') === 0 && bb[3].as('px') - bb[1].as('px') === 0) {
          try { L0.remove(); } catch (eRm) {}
        }
      }
    }
  } catch (eClean) {}
  applyProps(doc, nodes);
  // 让活动图层回到可见图层，避免保存时 Photoshop 自动取消隐藏当前层
  try { if (doc.layers.length && doc.layers[0].visible !== false) doc.activeLayer = doc.layers[0]; } catch (eAl) {}
  report.stageAfterProps = snap(doc);
  report.stageAfterClean = snap(doc);
  try { doc.selection.deselect(); } catch (eDs) {}
  var opts = new PhotoshopSaveOptions();
  opts.layers = true;
  opts.embedColorProfile = true;
  opts.annotations = false;
  opts.alphaChannels = true;
  doc.saveAs(File(outPath), opts, false, Extension.LOWERCASE);
  report.stageAfterSave = snap(doc);
  report.layers = dumpLayers(doc, 0);
  report.width = W;
  report.height = H;
  report.resolution = res;
  report.outPath = outPath;
  report.ok = true;
} catch (err) {
  report.errors.push('建层/导出异常: ' + err.message + ' (line ' + err.line + ')');
  report.ok = false;
}
try { app.preferences.rulerUnits = oldRuler; } catch (eR) {}
try {
  var jf = File(reportPath);
  jf.encoding = 'UTF-8';
  jf.open('w');
  jf.write(toJson(report));
  jf.close();
} catch (eJ) {}
`;
}

function runExtendScriptFile(jsxPath, timeoutMs = 300000) {
    return new Promise((resolve, reject) => {
        if (process.platform !== 'win32') return reject(new Error('ExtendScript COM 回退仅支持 Windows'));
        const runnerPath = path.join(os.tmpdir(), 'aurora-run-jsx-' + Date.now() + '.ps1');
        const runner = [
            'param([string]$JsxPath)',
            '$ErrorActionPreference = "Stop"',
            'try {',
            '  $ps = New-Object -ComObject Photoshop.Application',
            '  $ps.DoJavaScriptFile($JsxPath)',
            '  Write-Output "OK"',
            '} catch { Write-Output ("ERR " + $_.Exception.Message); exit 1 }'
        ].join('\r\n');
        fs.writeFileSync(runnerPath, '\uFEFF' + runner, 'utf8');
        const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', runnerPath, jsxPath], {
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
            try { child.kill(); } catch (_) {}
            reject(new Error('Photoshop ExtendScript 超时（' + Math.round(timeoutMs / 1000) + 's）'));
        }, timeoutMs);
        child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
        child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
        child.on('error', (err) => { clearTimeout(timer); reject(err); });
        child.on('close', (code) => {
            clearTimeout(timer);
            try { fs.rmSync(runnerPath, { force: true }); } catch (_) {}
            if (code !== 0 && /ERR /.test(stdout)) return reject(new Error(stdout.replace(/^ERR\s*/m, '').trim() || stderr || ('退出码 ' + code)));
            resolve(stdout.trim());
        });
    });
}

async function buildLayerPackAndExport(manifest, outPath) {
    const absOut = path.resolve(String(outPath || ''));
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    const tmpDir = path.join(os.tmpdir(), 'aurora-ps-script');
    fs.mkdirSync(tmpDir, { recursive: true });
    const tag = Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    const jsxPath = path.join(tmpDir, 'build_' + tag + '.jsx');
    const reportPath = path.join(tmpDir, 'report_' + tag + '.json');
    const jsx = buildJsx(manifest, absOut, reportPath);
    fs.writeFileSync(jsxPath, '\uFEFF' + jsx, 'utf8');
    try {
        await runExtendScriptFile(jsxPath);
        let report = null;
        try { report = JSON.parse(fs.readFileSync(reportPath, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { report = null; }
        if (!report) throw new Error('Photoshop 未返回建层报告');
        if (!report.ok) throw new Error((report.errors && report.errors.join('; ')) || 'Photoshop 建层失败');
        if (!fs.existsSync(absOut) || fs.statSync(absOut).size === 0) throw new Error('Photoshop 未生成 PSD 文件：' + absOut);
        return {
            ok: true,
            engine: 'photoshop-extendscript',
            docId: 0,
            name: report.docName || manifest.name,
            layerCount: report.layerCount,
            groupCount: report.groupCount,
            outPath: absOut,
            exported: { ok: true, path: absOut, engine: 'photoshop-extendscript' },
            tree: report.layers || [],
            errors: report.errors || []
        };
    } finally {
        try { fs.rmSync(jsxPath, { force: true }); } catch (_) {}
        try { fs.rmSync(reportPath, { force: true }); } catch (_) {}
    }
}

module.exports = { buildLayerPackAndExport, runExtendScriptFile, buildJsx };
