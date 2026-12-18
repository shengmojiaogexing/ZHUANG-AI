/* ============================================================
 * logger.js — ZHUANG-AI 实时后台日志中心
 *
 * 统一收集：生图并发任务、PS 选区采集/回贴、桥接通信、一键中性灰与报错信息。
 * 支持订阅实时推送、按分类过滤、导出纯文本与未读错误计数。
 * ============================================================ */
(function (root) {
    'use strict';

    var MAX_LOGS = 500;
    var entries = [];
    var listeners = [];
    var seq = 0;
    var unreadErrors = 0;

    function pad2(n) { return String(n).padStart(2, '0'); }
    function pad3(n) { return String(n).padStart(3, '0'); }

    function formatTime(ts) {
        var d = new Date(ts);
        return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()) + '.' + pad3(d.getMilliseconds());
    }

    function notify(entry, type) {
        for (var i = 0; i < listeners.length; i++) {
            try { listeners[i](entry, type || 'push'); } catch (ignore) {}
        }
    }

    function push(level, scope, message, opts) {
        var o = opts || {};
        var lv = ['info', 'ok', 'warn', 'err'].indexOf(level) >= 0 ? level : 'info';
        var ts = Number(o.ts) || Date.now();
        var item = {
            id: ++seq,
            ts: ts,
            time: formatTime(ts),
            level: lv,
            scope: String(scope || '系统'),
            taskTag: String(o.taskTag || ''),
            message: String(message == null ? '' : message),
            detail: o.detail ? String(o.detail) : ''
        };
        entries.push(item);
        if (entries.length > MAX_LOGS) {
            entries.splice(0, entries.length - MAX_LOGS);
        }
        if (lv === 'err') unreadErrors += 1;
        notify(item, 'push');
        return item;
    }

    function list(filter) {
        var f = String(filter || 'all');
        if (f === 'all') return entries.slice();
        if (f === 'err') return entries.filter(function (e) { return e.level === 'err' || e.level === 'warn'; });
        if (f === 'task') return entries.filter(function (e) { return e.scope === '任务' || e.scope === '中性灰' || e.scope === '校色' || !!e.taskTag; });
        if (f === 'bridge') return entries.filter(function (e) { return e.scope === '桥接' || e.scope === 'PS' || e.scope === '圆环' || e.scope === 'Flow'; });
        return entries.slice();
    }

    function clear() {
        entries = [];
        unreadErrors = 0;
        notify(null, 'clear');
    }

    function markErrorsRead() {
        if (unreadErrors === 0) return;
        unreadErrors = 0;
        notify(null, 'read');
    }

    function exportText(filter) {
        return list(filter).map(function (e) {
            var tag = e.taskTag ? (' [' + e.taskTag + ']') : '';
            var extra = e.detail ? (' | ' + e.detail) : '';
            return '[' + e.time + '] [' + e.level.toUpperCase() + '] [' + e.scope + ']' + tag + ' ' + e.message + extra;
        }).join('\n');
    }

    function subscribe(fn) {
        if (typeof fn !== 'function') return function () {};
        listeners.push(fn);
        return function () {
            var idx = listeners.indexOf(fn);
            if (idx >= 0) listeners.splice(idx, 1);
        };
    }

    root.ZhuangLogger = {
        push: push,
        info: function (scope, msg, opts) { return push('info', scope, msg, opts); },
        ok: function (scope, msg, opts) { return push('ok', scope, msg, opts); },
        warn: function (scope, msg, opts) { return push('warn', scope, msg, opts); },
        err: function (scope, msg, opts) { return push('err', scope, msg, opts); },
        list: list,
        clear: clear,
        exportText: exportText,
        subscribe: subscribe,
        errorCount: function () { return unreadErrors; },
        markErrorsRead: markErrorsRead
    };
})(window);
