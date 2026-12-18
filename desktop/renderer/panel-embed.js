/* 嵌入模式标记：被 panel-suite.html 以 iframe?embed=1 加载时隐藏各模块自己的标题栏，
   由统一工作台外壳提供标题栏、吸附左右与关闭按钮；独立窗口打开时不受影响。 */
(function () {
    'use strict';
    try {
        if (/[?&]embed=1(?:&|$)/.test(String(location.search || ''))) {
            document.documentElement.classList.add('embed-mode');
        }
    } catch (ignore) {}
})();
