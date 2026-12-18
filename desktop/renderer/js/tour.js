/* Aurora Studio · 新手引导（教程版专用）
 * 仅在 window.AURORA_TUTORIAL 为 true 时生效：首次启动自动走一遍，
 * 完成后清理全部引导元素，之后可在「设置 → 新手引导」重新播放。引导只做高亮与讲解，不改任何业务数据。
 */
(function (root) {
    'use strict';

    var ENABLED = !!root.AURORA_TUTORIAL;
    /* 完成标记按构建分桶：装完新包第一次打开自动走一遍，同一包后续再打开就跳过 */
    var DONE_KEY = 'aurora_tour_done_v1' + (function () {
        if (root.AURORA_BUILD) return '_' + String(root.AURORA_BUILD);
        var ver = '';
        try {
            var m = /\/(\d+\.\d+\.\d+)\s+Chrome\//.exec(String((root.navigator && root.navigator.userAgent) || ''));
            if (m) ver = '_' + m[1];
        } catch (ignore) {}
        return ver;
    })();
    var STYLE_ID = 'auroraTourStyle';

    if (!ENABLED) return;

    var steps = [];
    var idx = 0;
    var ui = null;
    var timers = [];

    function clearTimers() {
        while (timers.length) {
            try { clearTimeout(timers.pop()); } catch (ignore) {}
        }
    }

    function q(sel) {
        try { return document.querySelector(sel); } catch (ignore) { return null; }
    }

    function apiCall(name, arg) {
        try {
            if (root.AuroraAppApi && typeof root.AuroraAppApi[name] === 'function') {
                return root.AuroraAppApi[name](arg);
            }
        } catch (ignore) {}
        return null;
    }

    function gotoPage(page) {
        apiCall('setPage', page);
    }

    function clickChannelTab(tab) {
        var el = q('[data-set-tab="' + tab + '"]');
        if (el) el.click();
    }

    function readDone() {
        try { return root.localStorage.getItem(DONE_KEY) === '1'; } catch (ignore) { return false; }
    }

    function markDone() {
        try { root.localStorage.setItem(DONE_KEY, '1'); } catch (ignore) {}
    }

    steps = [
        {
            title: '欢迎使用 Aurora Studio',
            body: '这是一段新手引导，按顺序讲清：配置 API Key → 拉取模型 → 安装 PS 桥接 → 快速页修图 → 生图页出图 → RunningHub 运行工作流。随时可以点「跳过」。',
            target: null
        },
        {
            title: '① 先配好渠道与 API Key',
            body: '打开「设置 → 渠道与 Key」，选一个你手上有的渠道（墨墨API / New API / Google AI Studio / Vertex AI / GRS），把 Key 粘进去保存。只填你要用的那一个就行。',
            before: function () { gotoPage('settings'); },
            target: function () {
                var tab = q('#page-settings [data-set-tab]');
                return tab && tab.parentElement ? tab.parentElement : tab;
            }
        },
        {
            title: '② 拉取该渠道的模型',
            body: 'Key 填好后点「拉取模型」，软件会自动取回该渠道可用模型并写进模型下拉框，不用手抄模型名。',
            before: function () { gotoPage('settings'); clickChannelTab('momo'); },
            target: '#setMomoFetchModels',
            timeout: 320
        },
        {
            title: '③ 安装并连接 PS 桥接',
            body: '点左上角「等待 PS 桥接」这个状态条，会弹出一键安装向导：软件自动找到本机 Photoshop 并把桥接插件装进去（中途需要允许一次管理员权限）。装完重启 Photoshop，在菜单「增效工具 → Aurora Studio 桥接端 → Aurora 桥接」打开小面板，这里就会变成「已连接」；之后抓 PS 选区和回贴成图才可用。',
            target: '#deskBridgeBadge',
            timeout: 320
        },
        {
            title: '④ 快速页：选一个修图预设',
            body: '回到左侧「快速」页，第一步先挑预设（背景 / 毛发 / 面部 / 皮肤 / 光影…），选好后下面的滑块会跟着变成这个预设的参数。',
            before: function () { gotoPage('quick'); },
            target: '#lqPresetRail',
            timeout: 320
        },
        {
            title: '⑤ 快速页：写清你要的效果',
            body: '在意图框里补充要求（例如“皮肤通透、保留纹理、背景不变”），再按需微调强度、背景模式。留空也能用预设的默认描述直接跑。',
            before: function () { gotoPage('quick'); },
            target: '#lqPromptInput'
        },
        {
            title: '⑥ 快速页：开始生成',
            body: '先在 Photoshop 里圈出要修的区域（不选则整图），然后点「开始生成」。出图后可一键回贴到原图层，回贴时按需自动校色。用香蕉3 时还能在第一步导入「蒙版」：白色区域重绘、黑色区域保持原样，做局部精修。',
            before: function () { gotoPage('quick'); },
            target: '#lqGenerate'
        },
        {
            title: '⑦ 预览结果：单击放大，长按对比',
            body: '结果大图上：单击打开大图（可回贴 / 设为参考 / 保存），长按不放显示生成前的原图，松开回到成图，方便判断改动幅度。',
            before: function () { gotoPage('quick'); },
            target: '#lqResultStage',
            fallback: true
        },
        {
            title: '⑧ 生图页：更精细更详细的控制',
            body: '「生图」页是比快速页更精细、更详细的控制：自己写提示词，可加参考图（本地图片或直接抓 PS 选区），单独选模型、张数、清晰度（最高 8K，取决于模型）与是否自动校色，用来精确控制构图、风格与细节。',
            before: function () { gotoPage('create'); },
            target: '#promptInput',
            timeout: 240
        },
        {
            title: '⑨ 生图页：开始生成',
            body: '点右下角发送按钮开始生成；出图后同样支持单击放大、长按对比原图，并可回贴到画布、存到本地、或在「历史」里找回。',
            before: function () { gotoPage('create'); },
            target: '#runBtn'
        },
        {
            title: '⑩ RunningHub：跑云端工作流',
            body: '「RH应用」页填好 RunningHub 账号后，可浏览云端 AI 应用与工作流，填参数直接运行，结果同样能回贴到 Photoshop。',
            before: function () { gotoPage('runninghub'); },
            target: function () {
                var card = q('#page-runninghub .wx-card');
                return card || q('#page-runninghub');
            },
            timeout: 320
        },
        {
            title: '引导结束，开始用吧',
            body: '之后可以在「设置 → 新手引导」重新播放。配置、预设、历史、日志都在左侧导航里。',
            target: null
        }
    ];

    function injectStyle() {
        if (document.getElementById(STYLE_ID)) return;
        var css = '' +
            '.aurora-tour-mask{position:fixed;inset:0;background:rgba(12,12,14,.55);z-index:99990;}' +
            '.aurora-tour-hole{position:fixed;border-radius:10px;box-shadow:0 0 0 9999px rgba(12,12,14,.55),0 0 0 2px rgba(10,132,255,.85) inset;z-index:99991;pointer-events:none;transition:all .18s ease;}' +
            '.aurora-tour-tip{position:fixed;z-index:99992;width:344px;max-width:calc(100vw - 32px);background:#1f2024;color:#f5f5f7;border:1px solid rgba(255,255,255,.14);border-radius:12px;box-shadow:0 18px 48px rgba(0,0,0,.45);padding:14px 15px 12px;font-size:12.5px;line-height:1.6;}' +
            '.aurora-tour-title{font-size:13.5px;font-weight:600;margin-bottom:6px;color:#fff;}' +
            '.aurora-tour-body{color:#c9c9d1;}' +
            '.aurora-tour-foot{display:flex;align-items:center;gap:8px;margin-top:12px;}' +
            '.aurora-tour-progress{margin-right:auto;color:#8b8b95;font-size:11.5px;font-variant-numeric:tabular-nums;}' +
            '.aurora-tour-btn{height:26px;padding:0 12px;border-radius:6px;border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.06);color:#f5f5f7;font-size:12px;cursor:pointer;}' +
            '.aurora-tour-btn:hover{background:rgba(255,255,255,.12);}' +
            '.aurora-tour-btn.is-primary{background:#0a84ff;border-color:#0a84ff;color:#fff;}' +
            '.aurora-tour-btn.is-primary:hover{background:#0071e3;}' +
            '.aurora-tour-btn.is-ghost{border-color:transparent;background:transparent;color:#9a9aa3;}' +
            '.aurora-tour-btn.is-ghost:hover{color:#f5f5f7;background:rgba(255,255,255,.08);}' +
            '.aurora-tour-replay{position:fixed;right:16px;bottom:16px;z-index:99989;height:30px;padding:0 14px;border-radius:999px;border:1px solid rgba(255,255,255,.18);background:rgba(31,32,36,.92);color:#f5f5f7;font-size:12px;cursor:pointer;box-shadow:0 8px 24px rgba(0,0,0,.3);}' +
            '.aurora-tour-replay:hover{background:#2b2c31;}';
        var style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = css;
        document.head.appendChild(style);
    }

    function ensureUi() {
        if (ui) return ui;
        injectStyle();
        var mask = document.createElement('div');
        mask.className = 'aurora-tour-mask';
        var hole = document.createElement('div');
        hole.className = 'aurora-tour-hole';
        var tip = document.createElement('div');
        tip.className = 'aurora-tour-tip';
        tip.innerHTML = '<div class="aurora-tour-title"></div>' +
            '<div class="aurora-tour-body"></div>' +
            '<div class="aurora-tour-foot">' +
                '<span class="aurora-tour-progress"></span>' +
                '<button type="button" class="aurora-tour-btn is-ghost aurora-tour-skip">跳过</button>' +
                '<button type="button" class="aurora-tour-btn aurora-tour-prev">上一步</button>' +
                '<button type="button" class="aurora-tour-btn is-primary aurora-tour-next">下一步</button>' +
            '</div>';
        document.body.appendChild(mask);
        document.body.appendChild(hole);
        document.body.appendChild(tip);

        ui = {
            mask: mask,
            hole: hole,
            tip: tip,
            title: tip.querySelector('.aurora-tour-title'),
            body: tip.querySelector('.aurora-tour-body'),
            progress: tip.querySelector('.aurora-tour-progress'),
            prev: tip.querySelector('.aurora-tour-prev'),
            next: tip.querySelector('.aurora-tour-next'),
            skip: tip.querySelector('.aurora-tour-skip')
        };

        ui.next.addEventListener('click', function () {
            if (idx >= steps.length - 1) finish();
            else { idx += 1; render(); }
        });
        ui.prev.addEventListener('click', function () {
            if (idx > 0) { idx -= 1; render(); }
        });
        ui.skip.addEventListener('click', finish);
        root.addEventListener('resize', function () { if (ui) render(true); });
        document.addEventListener('keydown', function (ev) {
            if (!ui) return;
            if (ev.key === 'Escape') finish();
            else if (ev.key === 'ArrowRight') { if (idx < steps.length - 1) { idx += 1; render(); } }
            else if (ev.key === 'ArrowLeft') { if (idx > 0) { idx -= 1; render(); } }
        });
        return ui;
    }

    function resolveTarget(step) {
        if (!step.target) return null;
        var el = null;
        try {
            el = typeof step.target === 'function' ? step.target() : q(step.target);
        } catch (ignore) {
            el = null;
        }
        if (!el || !el.getBoundingClientRect) return null;
        var rect = el.getBoundingClientRect();
        if (rect.width < 4 || rect.height < 4) return null;
        return el;
    }

    function render(keepIdx) {
        var step = steps[idx];
        if (!step) return;
        var box = ensureUi();
        if (!keepIdx && step.before) {
            try { step.before(); } catch (ignore) {}
        }
        box.title.textContent = step.title || '';
        box.body.textContent = step.body || '';
        box.progress.textContent = (idx + 1) + ' / ' + steps.length;
        box.prev.style.visibility = idx === 0 ? 'hidden' : 'visible';
        box.next.textContent = idx === steps.length - 1 ? '完成' : '下一步';

        var place = function () {
            if (!box || !box.mask || !box.mask.parentNode) return;
            var el = resolveTarget(step);
            var tipW = 344;
            var tipH = box.tip.offsetHeight || 150;
            var vw = root.innerWidth;
            var vh = root.innerHeight;
            var centerTip = function () {
                box.hole.style.display = 'none';
                box.mask.style.display = 'block';
                box.mask.style.background = 'rgba(12,12,14,.55)';
                box.tip.style.left = Math.max(16, (vw - tipW) / 2) + 'px';
                box.tip.style.top = Math.max(16, (vh - tipH) / 2) + 'px';
            };
            if (!el) {
                centerTip();
                return;
            }
            try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (ignore) {}
            var r = el.getBoundingClientRect();
            var pad = 8;
            /* 保留遮罩层用于拦截点击，但改成透明；真正压暗靠高亮框外扩的阴影 */
            box.mask.style.display = 'block';
            box.mask.style.background = 'transparent';
            box.hole.style.display = 'block';
            box.hole.style.left = Math.max(0, r.left - pad) + 'px';
            box.hole.style.top = Math.max(0, r.top - pad) + 'px';
            box.hole.style.width = Math.min(vw, r.width + pad * 2) + 'px';
            box.hole.style.height = Math.min(vh, r.height + pad * 2) + 'px';

            var left = Math.min(Math.max(12, r.left - pad), Math.max(12, vw - tipW - 12));
            var below = r.bottom + pad + 12;
            var top;
            if (below + tipH <= vh - 12) top = below;
            else top = Math.max(12, r.top - pad - 12 - tipH);
            box.tip.style.left = left + 'px';
            box.tip.style.top = top + 'px';
        };
        /* 等页面切换/渲染完成后再定位一次，避免高亮框落在旧坐标上 */
        clearTimers();
        place();
        timers.push(setTimeout(place, step.timeout || 160));
        timers.push(setTimeout(place, (step.timeout || 160) + 260));
    }

    function removeReplayButton() {
        var old = document.getElementById('auroraTourReplay');
        if (old && old.parentNode) old.parentNode.removeChild(old);
    }

    function cleanup() {
        clearTimers();
        removeReplayButton();
        if (!ui) return;
        if (ui.mask.parentNode) ui.mask.parentNode.removeChild(ui.mask);
        if (ui.hole.parentNode) ui.hole.parentNode.removeChild(ui.hole);
        if (ui.tip.parentNode) ui.tip.parentNode.removeChild(ui.tip);
        ui = null;
    }

    function finish() {
        cleanup();
        markDone();
        if (root.AuroraAppApi && typeof root.AuroraAppApi.toast === 'function') {
            root.AuroraAppApi.toast('引导已结束，可在「设置 → 新手引导」重新播放');
        }
    }

    function start(fromStart) {
        cleanup();
        idx = 0;
        if (!fromStart) {
            /* 自动播放时先停默认页，让第一步不遮挡内容 */
        }
        render();
    }

    function boot() {
        /* 不再常驻右下角「新手引导」按钮：完成后不残留任何引导标识，重播入口在设置页 */
        removeReplayButton();
        if (!readDone()) {
            /* 装完首次打开就直接进入引导，只留一点时间让首屏渲染完 */
            setTimeout(function () { start(true); }, 320);
        }
    }

    root.AuroraTour = { start: function () { start(true); }, finish: finish };

    if (document.readyState === 'complete' || document.readyState === 'interactive') {
        setTimeout(boot, 400);
    } else {
        root.addEventListener('DOMContentLoaded', function () { setTimeout(boot, 400); });
    }
})(window);
