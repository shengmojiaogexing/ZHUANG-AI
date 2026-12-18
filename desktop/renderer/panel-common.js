/* 面板公共脚本：主题跟随（纯灰 / 纯白 / 暗黑） */
(function () {
    var api = window.AuroraPanelAPI;
    function applyTheme(theme) {
        var t = ['gray', 'white', 'dark'].indexOf(theme) >= 0 ? theme : 'gray';
        var cls = 'theme-' + t;
        ['theme-gray', 'theme-white', 'theme-dark'].forEach(function (c) {
            document.documentElement.classList.remove(c);
            if (document.body) document.body.classList.remove(c);
        });
        document.documentElement.classList.add(cls);
        if (document.body) document.body.classList.add(cls);
    }
    if (api && api.popup) {
        if (typeof api.popup.getTheme === 'function') {
            api.popup.getTheme().then(applyTheme).catch(function () {});
        }
        if (typeof api.popup.onTheme === 'function') {
            api.popup.onTheme(applyTheme);
        }
    }
    window.AuroraPanelTheme = { apply: applyTheme };
})();
