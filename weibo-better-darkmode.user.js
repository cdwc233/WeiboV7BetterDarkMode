// ==UserScript==
// @name         微博更好的深色模式
// @namespace    local.weibo-better-dark-mode
// @version      1.6.0
// @description  给微博V7提供更好的深色模式；内置信息流广告过滤（在接口响应层剔除，不留空白），可在油猴菜单中随时开关
// @match        https://weibo.com/*
// @match        https://www.weibo.com/*
// @match        https://s.weibo.com/*
// @license      MIT
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @grant        unsafeWindow
// @noframes
// ==/UserScript==

(() => {
    'use strict';

    /* ------------------------------------------------------------------
     * Part 1 - 信息流广告过滤
     * ------------------------------------------------------------------
     * 微博信息流是 vue-recycle-scroller 虚拟列表，每条微博的位置由布局引擎按高度
     * 缓存硬编码定位。事后用 CSS/DOM 隐藏广告卡片，缓存的占位高度不会回收，
     * 就会留下大块空白；强行挪动其它卡片又会与虚拟列表的按需渲染决策脱节。
     * 唯一干净的做法是在数据到达前端之前就把广告条目剔除，让布局引擎从未见过广告。
     * 本模块必须最早执行，因此挂在 @run-at document-start 并置于 IIFE 首位。
     * ------------------------------------------------------------------ */
    const feedFilterStorageKey = 'weibo-feed-ad-filter-enabled';
    const feedMenuPrefix = '\u4fe1\u606f\u6d41\u5e7f\u544a\u8fc7\u6ee4\uff1a'; // 信息流广告过滤：
    const feedMenuLabels = {
        on: '\u5f00',  // 开
        off: '\u5173'  // 关
    };
    const feedApiPattern = /\/ajax\/(feed|statuses)\/|\/ajax\/feed\?/;
    const adTitlePattern = /\u5e7f\u544a|\u70ed\u63a8|\u70ed\u95e8/; // 广告|热推|热门
    let feedFilterEnabled = readFeedFilterEnabled();

    function readFeedFilterEnabled() {
        return GM_getValue(feedFilterStorageKey, true) !== false;
    }

    // 判定一条微博数据是否为广告/推广（依据实测响应字段）。
    function isAdItem(item) {
        if (!item || typeof item !== 'object') return false;
        if (item.promotion) return true;                                                // 硬广标记 {ad_tag, adtype, ...}
        if (item.mblogtype !== undefined && Number(item.mblogtype) !== 0) return true;   // 0=正常 1=热推 2=广告
        if (typeof item.mark === 'string' && item.mark.indexOf('mark_ad') !== -1) return true; // 广告埋点
        if (item.ad_state || item.ad_marked) return true;                                // 其他接口变体字段
        if (item.title && item.title.text && adTitlePattern.test(item.title.text)) return true; // 卡片角标
        return false;
    }

    // 剔除 statuses 里的广告条目；since_id / max_id 翻页游标在顶层，不受影响。
    function cleanFeedJson(text) {
        try {
            const data = JSON.parse(text);
            if (!data || !Array.isArray(data.statuses) || data.statuses.length === 0) return text;
            const filtered = data.statuses.filter((item) => !isAdItem(item));
            if (filtered.length === data.statuses.length) return text; // 没有广告，原样返回
            data.statuses = filtered;
            return JSON.stringify(data);
        } catch (error) {
            return text; // 非 JSON 或解析失败，原样放行
        }
    }

    // 优先拿真正的页面 window，避免沙箱环境下 patch 落在包装对象上。
    function getPageWindow() {
        try {
            if (typeof unsafeWindow !== 'undefined' && unsafeWindow) {
                return unsafeWindow.wrappedJSObject || unsafeWindow;
            }
        } catch (error) {
            // 管理器不暴露 unsafeWindow 时退回当前作用域。
        }
        return window;
    }

    function installFeedFilter() {
        const pageWindow = getPageWindow();
        const PageXHR = pageWindow.XMLHttpRequest;
        const textDescriptor = PageXHR && PageXHR.prototype
            ? Object.getOwnPropertyDescriptor(PageXHR.prototype, 'responseText')
            : null;
        const PageResponse = pageWindow.Response || (typeof Response === 'function' ? Response : null);
        const PageHeaders = pageWindow.Headers || (typeof Headers === 'function' ? Headers : null);

        // ---- Hook XMLHttpRequest（axios 走这条路径）----
        if (PageXHR && PageXHR.prototype && textDescriptor && typeof textDescriptor.get === 'function') {
            const nativeOpen = PageXHR.prototype.open;
            const nativeSend = PageXHR.prototype.send;

            PageXHR.prototype.open = function (method, url) {
                this.__weiboDarkFeedRequest = typeof url === 'string' && feedApiPattern.test(url);
                return nativeOpen.apply(this, arguments);
            };

            PageXHR.prototype.send = function () {
                const xhr = this;
                if (xhr.__weiboDarkFeedRequest && (xhr.responseType === '' || xhr.responseType === 'text')) {
                    try {
                        Object.defineProperty(xhr, 'responseText', {
                            configurable: true,
                            get() {
                                const raw = textDescriptor.get.call(xhr);
                                // 开关在读取时判断，切换菜单后无需刷新即可生效。
                                if (!feedFilterEnabled) return raw;
                                const cache = xhr.__weiboDarkFeedCache;
                                if (cache && cache.raw === raw) return cache.cleaned;
                                const cleaned = cleanFeedJson(raw);
                                xhr.__weiboDarkFeedCache = { raw, cleaned };
                                return cleaned;
                            }
                        });
                    } catch (error) {
                        // defineProperty 失败则保留原生行为
                    }
                }
                return nativeSend.apply(this, arguments);
            };
        }

        // ---- Hook fetch（部分新代码走这条路径）----
        const nativeFetch = pageWindow.fetch;
        if (typeof nativeFetch === 'function' && PageResponse) {
            pageWindow.fetch = function (input) {
                const pending = nativeFetch.apply(this, arguments);
                const url = typeof input === 'string' ? input : (input && input.url) || '';
                if (!feedFilterEnabled || !url || !feedApiPattern.test(url)) return pending;
                return pending.then((response) => {
                    if (!response || !response.ok || typeof response.clone !== 'function') return response;
                    return response.clone().text().then((text) => {
                        const cleaned = cleanFeedJson(text);
                        if (cleaned === text) return response; // 没有广告，直接复用原响应
                        const init = { status: response.status, statusText: response.statusText };
                        if (PageHeaders) {
                            const headers = new PageHeaders();
                            response.headers.forEach((value, key) => {
                                // 响应体已改写并解压，长度和编码头必须丢弃。
                                if (key === 'content-length' || key === 'content-encoding') return;
                                headers.set(key, value);
                            });
                            init.headers = headers;
                        }
                        return new PageResponse(cleaned, init);
                    });
                });
            };
        }
    }

    try {
        installFeedFilter();
    } catch (error) {
        // 广告过滤不可用时不影响深色模式。
    }

    /* ------------------------------------------------------------------
     * Part 2 - 深色模式
     * ------------------------------------------------------------------ */
    const themeModeStorageKey = 'weibo-dark-mode-fix-mode';
    const themeModes = ['dark', 'light', 'system'];
    const themeModeLabels = {
        dark: '\u5f00',
        light: '\u5173',
        system: '\u8ddf\u968f\u6d4f\u89c8\u5668'
    };
    const menuPrefix = '\u6df1\u8272\u6a21\u5f0f\uff1a';
    const preloadAttribute = 'data-weibo-tv-dark-preload';
    const searchAttribute = 'data-weibo-search-dark';
    const articleAttribute = 'data-weibo-article-dark';
    const systemThemeQuery = window.matchMedia('(prefers-color-scheme: dark)');
    let preloadStyle = null;
    let searchStyle = null;
    let articleStyle = null;
    let pending = false;
    let themeMode = readThemeMode();

    function readThemeMode() {
        const mode = GM_getValue(themeModeStorageKey, 'system');
        return themeModes.includes(mode) ? mode : 'system';
    }

    function effectiveTheme() {
        if (themeMode === 'dark') return 'dark';
        if (themeMode === 'light') return 'light';
        return systemThemeQuery.matches ? 'dark' : 'light';
    }

    let themeMenuId = null;
    let feedMenuId = null;

    // 菜单项标题需要随状态变化，因此注销旧项后重新注册；
    // 不支持 GM_unregisterMenuCommand 的管理器会追加新项，属可接受的降级。
    function registerMenu(id, label, handler) {
        if (id !== null && typeof GM_unregisterMenuCommand === 'function') {
            try {
                GM_unregisterMenuCommand(id);
            } catch (error) {
                // 旧版管理器不支持注销，忽略即可。
            }
        }
        return GM_registerMenuCommand(label, handler);
    }

    function registerThemeMenu() {
        themeMenuId = registerMenu(themeMenuId, `${menuPrefix}${themeModeLabels[themeMode]}`, () => {
            const index = themeModes.indexOf(themeMode);
            themeMode = themeModes[(index + 1) % themeModes.length];
            GM_setValue(themeModeStorageKey, themeMode);
            location.reload();
        });
    }

    // 广告过滤开关：即时生效，不刷新页面。
    function registerFeedMenu() {
        const label = `${feedMenuPrefix}${feedFilterEnabled ? feedMenuLabels.on : feedMenuLabels.off}`;
        feedMenuId = registerMenu(feedMenuId, label, () => {
            feedFilterEnabled = !feedFilterEnabled;
            GM_setValue(feedFilterStorageKey, feedFilterEnabled);
            registerFeedMenu();
        });
    }

    function registerMenus() {
        registerThemeMenu();
        registerFeedMenu();
    }

    function setPreload(root, enabled) {
        if (!enabled) {
            root.removeAttribute(preloadAttribute);
            if (preloadStyle) preloadStyle.remove();
            preloadStyle = null;
            return;
        }

        if (!root.hasAttribute(preloadAttribute)) root.setAttribute(preloadAttribute, '');
        if (preloadStyle && preloadStyle.isConnected) return;
        preloadStyle = document.createElement('style');
        preloadStyle.textContent =
            `html[${preloadAttribute}], html[${preloadAttribute}] body { background-color: #111 !important; }` +
            `html[${preloadAttribute}] { color-scheme: dark; }`;
        (document.head || root).appendChild(preloadStyle);
    }

    function setSearchTheme(root, enabled) {
        root.toggleAttribute(searchAttribute, enabled);
        if (!enabled || (searchStyle && searchStyle.isConnected)) return;

        searchStyle = document.createElement('style');
        searchStyle.textContent = `
            html[${searchAttribute}], html[${searchAttribute}] body {
                background: #111 !important;
                color: #e7e7e7 !important;
                color-scheme: dark;
            }
            html[${searchAttribute}] .Nav_panel_YI3-j,
            html[${searchAttribute}] .m-main-nav,
            html[${searchAttribute}] .card-wrap,
            html[${searchAttribute}] .m-wrap,
            html[${searchAttribute}] .m-box,
            html[${searchAttribute}] .m-layer,
            html[${searchAttribute}] .woo-pop-wrap,
            html[${searchAttribute}] .woo-pop-content,
            html[${searchAttribute}] .woo-panel-main,
            html[${searchAttribute}] .woo-input-wrap,
            html[${searchAttribute}] .woo-dialog-main,
            html[${searchAttribute}] .woo-dialog-content {
                background-color: #191919 !important;
                border-color: #353535 !important;
            }
            html[${searchAttribute}] .card-wrap *,
            html[${searchAttribute}] .m-main-nav *,
            html[${searchAttribute}] .Nav_panel_YI3-j *,
            html[${searchAttribute}] .woo-panel-main *,
            html[${searchAttribute}] .woo-dialog-main * {
                border-color: #353535;
            }
            html[${searchAttribute}] .card-wrap,
            html[${searchAttribute}] .m-main-nav,
            html[${searchAttribute}] .Nav_panel_YI3-j,
            html[${searchAttribute}] .woo-panel-main,
            html[${searchAttribute}] .woo-dialog-main,
            html[${searchAttribute}] .woo-dialog-content,
            html[${searchAttribute}] .m-wrap,
            html[${searchAttribute}] .m-box,
            html[${searchAttribute}] .m-layer,
            html[${searchAttribute}] .woo-pop-content,
            html[${searchAttribute}] input,
            html[${searchAttribute}] textarea {
                color: #e7e7e7 !important;
            }
            html[${searchAttribute}] .card-wrap a:not(.woo-button-main),
            html[${searchAttribute}] .m-main-nav a:not(.cur),
            html[${searchAttribute}] .Nav_panel_YI3-j a,
            html[${searchAttribute}] .card-wrap .from,
            html[${searchAttribute}] .card-wrap .woo-font,
            html[${searchAttribute}] .m-main-nav .nav-icon {
                color: #a9a9a9 !important;
            }
            /* Keep topic, mention, and other links in post bodies recognizable. */
            html[${searchAttribute}] #pl_feedlist_index :is([node-type="feed_list_content"], .card-feed .txt) a[href],
            html[${searchAttribute}] #pl_feedlist_index :is([node-type="feed_list_content"], .card-feed .txt) a[href] * {
                color: #eb7350 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .card-ai-search_titleText {
                color: #e7e7e7 !important;
            }
            /* Quoted or reposted posts use their own legacy card surface. */
            html[${searchAttribute}] #pl_feedlist_index .card-comment .con,
            html[${searchAttribute}] #pl_feedlist_index .card-comment [node-type="feed_list_forwardContent"] {
                background-color: #131313 !important;
                color: #bfbfbf !important;
                border-color: #353535 !important;
            }
            /* Toutiao article previews retain a separate, light information panel. */
            html[${searchAttribute}] #pl_feedlist_index [data-weibo-article-card] {
                background-color: #131313 !important;
                color: #e7e7e7 !important;
                border-color: #454545 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index [data-weibo-article-card] * {
                color: #e7e7e7 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index [data-weibo-article-card] a[href*="/ttarticle"]:hover,
            html[${searchAttribute}] #pl_feedlist_index [data-weibo-article-card] a[href*="/ttarticle"]:hover * {
                color: #ff8200 !important;
            }
            html[${searchAttribute}] #pl_pic_feedlist [data-weibo-picture-card] {
                background-color: #191919 !important;
                border-color: #353535 !important;
            }
            /* Topic-search results are direct children of the topic result list. */
            html[${searchAttribute}] body[data-weibo-topic-search] #pl_feedlist_index > div > div:hover {
                background-color: #303030 !important;
            }
            html[${searchAttribute}] body[data-weibo-topic-search] #pl_feedlist_index :is(a[href*="/weibo?q="], a.name) {
                color: #e7e7e7 !important;
            }
            html[${searchAttribute}] body[data-weibo-topic-search] #pl_feedlist_index :is(a[href*="/weibo?q="], a.name):hover,
            html[${searchAttribute}] body[data-weibo-topic-search] #pl_feedlist_index :is(a[href*="/weibo?q="], a.name):hover * {
                color: #ff8200 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .card-comment :is(.txt, .name) {
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .card-comment :is(.func, .from, .act, .act a, .act button, .act .woo-font, .act svg) {
                color: #a9a9a9 !important;
                border-color: #353535 !important;
            }
            /* Expanded image viewer controls and thumbnail rail. */
            html[${searchAttribute}] #pl_feedlist_index .media.media-pic-zoom,
            html[${searchAttribute}] #pl_feedlist_index .media.media-pic-zoom :is(.choose-pic, [node-type="picChoose"], .more-pic, [node-type="recBox"]) {
                background-color: #131313 !important;
                color: #bfbfbf !important;
                border-color: #353535 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .media.media-pic-zoom .tab :is(a, .wbicon),
            html[${searchAttribute}] #pl_feedlist_index .media.media-pic-zoom .more-pic :is(a, .close) {
                color: #bfbfbf !important;
                border-color: #353535 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .media.media-pic-zoom .tab a:hover {
                background-color: #131313 !important;
                color: #ff8200 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .media.media-pic-zoom [node-type="picChoose"] li.cur {
                border-color: #ff8200 !important;
            }
            html[${searchAttribute}] .m-note {
                background-color: #453805 !important;
                color: #f2d66a !important;
            }
            /* Search suggestions and all Woo popovers. */
            html[${searchAttribute}] .woo-pop-main,
            html[${searchAttribute}] .woo-pop-main .woo-pop-wrap-main {
                background-color: #191919 !important;
                color: #e7e7e7 !important;
                border-color: #3a3a3a !important;
            }
            html[${searchAttribute}] .woo-pop-main a,
            html[${searchAttribute}] .woo-pop-main button,
            html[${searchAttribute}] .woo-pop-main button *,
            html[${searchAttribute}] .SearchBar_result_1bQmd *,
            html[${searchAttribute}] .SearchBar_wrap_14lCd,
            html[${searchAttribute}] .SearchBar_wrap_14lCd * {
                color: #dedede !important;
            }
            html[${searchAttribute}] .woo-pop-main button:hover {
                background-color: #303030 !important;
                color: #e7e7e7 !important;
            }
            html[${searchAttribute}] :is(.woo-pop-content, .woo-pop-wrap-main) :is(button, a, span) {
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] :is(.woo-pop-content, .woo-pop-wrap-main) :is(button, a, span) * {
                color: inherit !important;
            }
            html[${searchAttribute}] :is(.woo-pop-content, .woo-pop-wrap-main) button:hover,
            html[${searchAttribute}] :is(.woo-pop-content, .woo-pop-wrap-main) a:hover {
                color: #e7e7e7 !important;
            }
            html[${searchAttribute}] .Nav_right_pDw0F .IconBox_btn_10GoC:not(.IconBox_pub_1zIJ8) {
                background-color: #2c2c2c !important;
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] .Nav_right_pDw0F .IconBox_btn_10GoC:not(.IconBox_pub_1zIJ8):hover {
                background-color: #303030 !important;
                color: #e7e7e7 !important;
            }
            html[${searchAttribute}] .Nav_right_pDw0F .IconBox_btn_10GoC:not(.IconBox_pub_1zIJ8) .IconBox_icon_1dS2Y {
                color: inherit !important;
            }
            html[${searchAttribute}] .SearchBar_result_1bQmd .SearchBar_maxText_Y8oAx,
            html[${searchAttribute}] .SearchBar_result_1bQmd .SearchBar_sDesc_u7VCT,
            html[${searchAttribute}] .SearchBar_result_1bQmd .SearchBar_searchIcon_2xH6V,
            html[${searchAttribute}] .SearchBar_result_1bQmd .woo-font {
                color: #969696 !important;
            }
            html[${searchAttribute}] .SearchBar_wrap_14lCd,
            html[${searchAttribute}] .SearchBar_wrap_14lCd.Nav_barForcus_L6wsV {
                background-color: #191919 !important;
                border-color: #353535 !important;
                box-shadow: none !important;
            }
            html[${searchAttribute}] .SearchBar_wrap_14lCd .woo-input-wrap {
                border-color: #454545 !important;
            }
            html[${searchAttribute}] .SearchBar_rsItem_220Kh:hover,
            html[${searchAttribute}] .SearchBar_weiboTopBox_3UYif:hover,
            html[${searchAttribute}] .woo-pop-item-main:hover {
                background-color: #303030 !important;
            }

            /* Top navigation retains its dark hover and selected state. */
            html[${searchAttribute}] .Nav_panel_YI3-j .Ctrls_alink_1L3hP:hover .Ctrls_item_3KzNH,
            html[${searchAttribute}] .Nav_panel_YI3-j .Ctrls_tab_sa2Mv[aria-current="page"] .Ctrls_item_3KzNH,
            html[${searchAttribute}] .Nav_panel_YI3-j .Ctrls_tab_sa2Mv[class*="active"] .Ctrls_item_3KzNH {
                background-color: #303030 !important;
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] .Nav_panel_YI3-j .Ctrls_alink_1L3hP:hover .Ctrls_item_3KzNH :is(svg, .Ctrls_icon_2mxB4),
            html[${searchAttribute}] .Nav_panel_YI3-j .Ctrls_tab_sa2Mv[aria-current="page"] .Ctrls_item_3KzNH :is(svg, .Ctrls_icon_2mxB4),
            html[${searchAttribute}] .Nav_panel_YI3-j .Ctrls_tab_sa2Mv[class*="active"] .Ctrls_item_3KzNH :is(svg, .Ctrls_icon_2mxB4) {
                color: #bfbfbf !important;
            }

            /* Search navigation and its hover or selected states. */
            html[${searchAttribute}] .m-main-nav li > a:hover {
                background-color: #303030 !important;
            }
            html[${searchAttribute}] .m-main-nav li > a.cur {
                background-color: transparent !important;
                color: #ff8200 !important;
            }
            html[${searchAttribute}] .m-main-nav li > a:hover *,
            html[${searchAttribute}] .m-main-nav li > a.cur * {
                color: inherit !important;
            }

            /* User-search category tabs, filters, and result cards. */
            html[${searchAttribute}] .m-sub-nav,
            html[${searchAttribute}] .m-filtertab,
            html[${searchAttribute}] .m-filtertab .more-list,
            html[${searchAttribute}] .card-user-b {
                background-color: #191919 !important;
                color: #bfbfbf !important;
                border-color: #353535 !important;
            }
            html[${searchAttribute}] .card-user-b:hover {
                background-color: #303030 !important;
            }
            html[${searchAttribute}] .m-sub-nav li > a,
            html[${searchAttribute}] .m-filtertab :is(.filter-list > li > span, .tab-r),
            html[${searchAttribute}] .m-filtertab :is(.filter-list > li > span, .tab-r) .woo-button-icon {
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] .m-sub-nav li > a.cur {
                color: #ff8200 !important;
            }
            html[${searchAttribute}] .m-sub-nav li > a:hover {
                background-color: transparent !important;
                color: #ff8200 !important;
            }
            html[${searchAttribute}] .m-filtertab .more-list li > a {
                background-color: transparent !important;
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] .m-filtertab .more-list li:hover > a {
                background-color: #303030 !important;
                color: #ff8200 !important;
            }
            html[${searchAttribute}] [data-weibo-region-picker] {
                background-color: #191919 !important;
                color: #bfbfbf !important;
                border-color: #353535 !important;
            }
            html[${searchAttribute}] [data-weibo-region-picker] * {
                border-color: #353535 !important;
            }
            html[${searchAttribute}] [data-weibo-region-picker] :is(dt, dd, span, a) {
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] [data-weibo-region-picker] li > a {
                background-color: #2c2c2c !important;
                color: #e7e7e7 !important;
            }
            html[${searchAttribute}] [data-weibo-region-picker] :is(li:first-child > a, .cur > a, .current > a, .active > a) {
                color: #ff8200 !important;
            }
            html[${searchAttribute}] [data-weibo-region-picker] li > a:hover {
                background-color: #303030 !important;
                color: #ff8200 !important;
            }
            html[${searchAttribute}] .card-user-b .info .name {
                color: #e7e7e7 !important;
            }
            html[${searchAttribute}] .card-user-b .info .name:hover {
                color: #ff8200 !important;
            }
            html[${searchAttribute}] .card-user-b .info :is(p, .s-nobr) {
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] body.wbs-user .card-user-b .btn,
            html[${searchAttribute}] body.wbs-user .card-user-b .btn :is(button, a, .woo-button-default, .woo-button) {
                background-color: transparent !important;
                color: #e7e7e7 !important;
            }
            html[${searchAttribute}] body.wbs-user .card-user-b .btn :is(button, a, .woo-button-default, .woo-button):hover,
            html[${searchAttribute}] body.wbs-user .card-user-b :is(button.btn, a.btn):hover {
                background-color: #131313 !important;
            }
            html[${searchAttribute}] body.wbs-user .card-user-b :is(.btn, .btn :is(button, a, .woo-button-default, .woo-button))[data-weibo-followed] {
                border-color: #e7e7e7 !important;
            }
            html[${searchAttribute}] body.wbs-user .card-user-b :is(.btn, .btn :is(button, a, .woo-button-default, .woo-button)):not([data-weibo-followed]) {
                border-color: #ff8200 !important;
            }
            html[${searchAttribute}] body.wbs-user :is(.m-page2, .m-error) {
                background-color: #191919 !important;
                color: #bfbfbf !important;
                border-color: #353535 !important;
            }
            html[${searchAttribute}] body.wbs-user .m-page2 :is(.page-list a, .prev, .next, .page-info, .go-page) {
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] body.wbs-user .m-page2 .page-list li > a:hover {
                background-color: #303030 !important;
                color: #e7e7e7 !important;
            }
            html[${searchAttribute}] body.wbs-user .m-page2 .page-list li.cur > a {
                background-color: #2c2c2c !important;
                color: #ff8200 !important;
            }
            html[${searchAttribute}] body.wbs-user .m-page2 .go-input {
                background-color: #282828 !important;
                color: #e7e7e7 !important;
                border-color: #454545 !important;
            }
            html[${searchAttribute}] body.wbs-user .m-error a {
                color: #ff8200 !important;
            }

            /* Topic header and the topic-specific post editor. */
            html[${searchAttribute}] #pl_topic_header.card-topic {
                background-color: #191919 !important;
                color: #e7e7e7 !important;
                border-color: #353535 !important;
            }
            html[${searchAttribute}] #pl_topic_header :is(.msg, .info, .title, .card-topic-b),
            html[${searchAttribute}] #pl_topic_header :is(h1, h1 a, .card-topic-b a) {
                color: #e7e7e7 !important;
            }
            html[${searchAttribute}] #pl_topic_header .total,
            html[${searchAttribute}] #pl_topic_header .total * {
                color: #a9a9a9 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index [node-type="sendweibo"] textarea[node-type="textEl"] {
                background-color: #282828 !important;
                color: #e7e7e7 !important;
                border-color: #454545 !important;
                box-shadow: none !important;
            }
            html[${searchAttribute}] #pl_feedlist_index [node-type="sendweibo"] textarea[node-type="textEl"]:focus {
                background-color: #2c2c2c !important;
                border-color: #555 !important;
                box-shadow: none !important;
            }

            /* Legacy comment composer, list, and load-more footer. */
            html[${searchAttribute}] #pl_feedlist_index :is([node-type="commentList"], .WB_feed_publish, .WB_feed_repeat) {
                background-color: #191919 !important;
                color: #bfbfbf !important;
                border-color: #353535 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index :is([node-type="commentList"], .WB_feed_publish, .WB_feed_repeat) textarea,
            html[${searchAttribute}] #pl_feedlist_index :is([node-type="commentList"], .WB_feed_publish, .WB_feed_repeat) .input {
                background-color: #282828 !important;
                color: #e7e7e7 !important;
                border-color: #454545 !important;
                box-shadow: none !important;
            }
            html[${searchAttribute}] #pl_feedlist_index :is([node-type="commentList"], .WB_feed_publish, .WB_feed_repeat) textarea:focus {
                background-color: #2c2c2c !important;
                border-color: #555 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index :is([node-type="commentList"], .WB_feed_publish, .WB_feed_repeat) textarea::placeholder {
                color: #8a8a8a !important;
            }
            html[${searchAttribute}] #pl_feedlist_index :is([node-type="commentList"], .WB_feed_repeat) :is(.WB_text, [node-type="comment_content"]) a[href],
            html[${searchAttribute}] #pl_feedlist_index :is([node-type="commentList"], .WB_feed_repeat) :is(.WB_text, [node-type="comment_content"]) a[href] * {
                color: #eb7350 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index :is([node-type="commentList"], .WB_feed_repeat) :is(a.name[href], a.user_name[href], a[usercard][href]),
            html[${searchAttribute}] #pl_feedlist_index :is([node-type="commentList"], .WB_feed_repeat) :is(a.name[href], a.user_name[href], a[usercard][href]) * {
                color: #eb7350 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .card-together .card-review .txt a[href],
            html[${searchAttribute}] #pl_feedlist_index .card-together .card-review .txt a[href] * {
                color: #eb7350 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index :is([node-type="commentList"], .WB_feed_publish, .WB_feed_repeat) :is([node-type="submit"], .W_btn_a) {
                background-color: #ff8200 !important;
                color: #fff !important;
                border-color: #ff8200 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index :is([node-type="commentList"], .WB_feed_publish, .WB_feed_repeat) :is([node-type="submit"], .W_btn_a) * {
                color: inherit !important;
            }
            html[${searchAttribute}] #pl_feedlist_index [node-type="commentList"] .s-btn-a[node-type="btnText"] {
                background-color: #ff8200 !important;
                color: #fff !important;
                border-color: #ff8200 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index :is([node-type="commentList"], .WB_feed_publish, .WB_feed_repeat) .s-btn-a.disable {
                background-color: #814c15 !important;
                border-color: #814c15 !important;
                color: #fff !important;
            }
            html[${searchAttribute}] #pl_feedlist_index :is([node-type="commentList"], .WB_feed_publish, .WB_feed_repeat) .WB_cardmore,
            html[${searchAttribute}] #pl_feedlist_index .WB_cardmore {
                background-color: #191919 !important;
                color: #bfbfbf !important;
                border-color: #353535 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index :is([node-type="commentList"], .WB_feed_publish, .WB_feed_repeat) .WB_cardmore :is(a, span),
            html[${searchAttribute}] #pl_feedlist_index .WB_cardmore :is(a, span) {
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] #pl_feedlist_index :is([node-type="commentList"], .WB_feed_publish, .WB_feed_repeat) .WB_cardmore:hover :is(a, span),
            html[${searchAttribute}] #pl_feedlist_index .WB_cardmore:hover :is(a, span) {
                color: #eb7350 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index [node-type="feed_list_repeat"] .card-more-a,
            html[${searchAttribute}] #pl_feedlist_index [node-type="feed_list_repeat"] .card-more-a > a {
                background-color: #191919 !important;
                color: #bfbfbf !important;
                border-color: #353535 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index [node-type="feed_list_repeat"] .card-more-a > a:hover,
            html[${searchAttribute}] #pl_feedlist_index [node-type="feed_list_repeat"] .card-more-a > a:hover * {
                color: #eb7350 !important;
            }

            /* Search-result vote cards. */
            html[${searchAttribute}] #pl_feedlist_index [class*="card-vote_wrap"] {
                background-color: #131313 !important;
                border-color: #353535 !important;
                color: #e7e7e7 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index [class*="card-vote_wrap"] :is([class*="card-vote_tit"], [class*="vote-item_text"], [class*="vote-item_cut"]) {
                color: #e7e7e7 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index [class*="card-vote_wrap"] :is([class*="vote-item_item"], .woo-panel-main) {
                background-color: #191919 !important;
                border-color: #353535 !important;
                color: #e7e7e7 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index [class*="card-vote_wrap"] [class*="vote-item_bg"] {
                background-color: #2c2c2c !important;
            }
            html[${searchAttribute}] #pl_feedlist_index [class*="card-vote_wrap"] :is([class*="vote-item_right"], [class*="card-vote_info"]) {
                color: #a9a9a9 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index [class*="card-vote_wrap"] [class*="card-vote_info"] a[href] {
                color: #eb7350 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index [class*="card-vote_wrap"] [class*="vote-item_item"]:hover {
                border-color: #eb7350 !important;
            }

            /* Legacy expression picker used by search-result comments. */
            html[${searchAttribute}] .m-layer-face,
            html[${searchAttribute}] .m-layer-face :is(.face-box, .tab, .face) {
                background-color: #191919 !important;
                border-color: #454545 !important;
                color: #e7e7e7 !important;
            }
            html[${searchAttribute}] .m-layer-face [node-type="categorys"] {
                border-color: #353535 !important;
            }
            html[${searchAttribute}] .m-layer-face [node-type="categorys"] a {
                background-color: transparent !important;
                border-color: transparent !important;
            }
            html[${searchAttribute}] .m-layer-face [node-type="categorys"] a.cur {
                background-color: #191919 !important;
                border-bottom-color: #eb7350 !important;
            }
            /* Category tabs draw the same kind of pseudo-element hover circle as the face cells. */
            html[${searchAttribute}] .m-layer-face [node-type="categorys"] a:hover::before,
            html[${searchAttribute}] .m-layer-face [node-type="categorys"] a:hover::after,
            html[${searchAttribute}] .m-layer-face [node-type="categorys"] li:hover::before,
            html[${searchAttribute}] .m-layer-face [node-type="categorys"] li:hover::after {
                background-color: #2E2318 !important;
            }
            html[${searchAttribute}] .m-layer-face :is([node-type="hotFace"], .faces_list) li {
                background-color: transparent !important;
            }
            html[${searchAttribute}] .m-layer-face :is([node-type="hotFace"], .faces_list) li > a {
                background-color: transparent !important;
                border-radius: 50% !important;
            }
            html[${searchAttribute}] .m-layer-face :is([node-type="hotFace"], .faces_list) li:hover > a {
                background-color: transparent !important;
            }
            /* The native hover highlight is a light circle drawn by the cell's ::after pseudo-element. */
            html[${searchAttribute}] .m-layer-face :is([node-type="hotFace"], .faces_list) li:hover::after,
            html[${searchAttribute}] .m-layer-face :is([node-type="hotFace"], .faces_list) li:hover > a::after {
                background-color: #2E2318 !important;
            }
            html[${searchAttribute}] .m-layer-face [node-type="inner"]::-webkit-scrollbar-track {
                background-color: #191919 !important;
            }
            html[${searchAttribute}] .m-layer-face [node-type="inner"]::-webkit-scrollbar-thumb {
                background-color: #454545 !important;
            }
            html[${searchAttribute}] .m-layer-face .arrow .br {
                border-bottom-color: #454545 !important;
            }
            html[${searchAttribute}] .m-layer-face .arrow .bg {
                border-bottom-color: #191919 !important;
            }

            /* The gray link rule above overrides Weibo's native orange hover and the inline
               orange style injected while a comment thread is open, so restore it explicitly. */
            html[${searchAttribute}] #pl_feedlist_index .card-act :is(a[action-type="feed_list_forward"], a[action-type="feed_list_comment"], a[action-type="feed_list_like"]):hover,
            html[${searchAttribute}] #pl_feedlist_index .card-act :is(a[action-type="feed_list_forward"], a[action-type="feed_list_comment"], a[action-type="feed_list_like"]):hover *,
            html[${searchAttribute}] #pl_feedlist_index .card-act a[action-type="feed_list_comment"][style*="--w-brand"],
            html[${searchAttribute}] #pl_feedlist_index .card-act a[action-type="feed_list_comment"][style*="--w-brand"] * {
                color: #eb7350 !important;
            }
            /* Match the like hover treatment without altering its active state. */
            html[${searchAttribute}] #pl_feedlist_index .card-feed .card-act li:nth-child(-n + 2) > a:hover :is(.wbicon, .woo-font, .W_ficon, svg) {
                border-radius: 50% !important;
                background-color: #302316 !important;
                box-shadow: 0 0 0 9px #302316 !important;
                color: #eb7350 !important;
                fill: #eb7350 !important;
            }

            /* Forward dialog. */
            html[${searchAttribute}] .m-layer[node-type="outer"],
            html[${searchAttribute}] .m-layer[node-type="outer"] :is(.header, .inner, .card, .card-sender) {
                background-color: #191919 !important;
                color: #e7e7e7 !important;
                border-color: #353535 !important;
            }
            html[${searchAttribute}] .m-layer[node-type="outer"] {
                border-radius: 10px !important;
                overflow: hidden !important;
            }
            /* 转发/评论弹窗的编辑器工具栏（表情、图片、话题等）展开后，内容会高于
               弹窗写死的固定高度，被底边压住甚至裁掉。这里让含输入框的弹窗按内容
               撑高，并放开 overflow，避免工具栏被截断。:has() 不支持的浏览器会整条
               丢弃，安全降级，不影响高级搜索等其它弹层。 */
            html[${searchAttribute}] .m-layer[node-type="outer"]:has(textarea[node-type="textEl"]) {
                height: auto !important;
                max-height: none !important;
                overflow: visible !important;
            }
            html[${searchAttribute}] .m-layer[node-type="outer"] .header {
                border-bottom-color: #353535 !important;
            }
            html[${searchAttribute}] .m-layer[node-type="outer"] :is(.header .title, .header .title *, .header .close) {
                color: #e7e7e7 !important;
            }
            html[${searchAttribute}] .m-layer[node-type="outer"] .tab :is(span, li) {
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] .m-layer[node-type="outer"] .tab li {
                background-color: #131313 !important;
                border-color: #353535 !important;
            }
            html[${searchAttribute}] .m-layer[node-type="outer"] .tab li.selected {
                background-color: #191919 !important;
                color: #e7e7e7 !important;
            }
            html[${searchAttribute}] .m-layer[node-type="outer"] .content,
            html[${searchAttribute}] .m-layer[node-type="outer"] .content p {
                background-color: #282828 !important;
                color: #bfbfbf !important;
                border-color: #454545 !important;
            }
            html[${searchAttribute}] .m-layer[node-type="outer"] .content a {
                color: #ff8200 !important;
            }
            html[${searchAttribute}] .m-layer[node-type="outer"] .num,
            html[${searchAttribute}] .m-layer[node-type="outer"] .num * {
                color: #a9a9a9 !important;
            }
            html[${searchAttribute}] .m-layer[node-type="outer"] textarea[node-type="textEl"],
            html[${searchAttribute}] .m-layer[node-type="outer"] .input-wrap-share .input {
                background-color: #282828 !important;
                color: #e7e7e7 !important;
                border-color: #ff8200 !important;
                box-shadow: none !important;
            }
            html[${searchAttribute}] .m-layer[node-type="outer"] :is(.opt, .opt *) {
                color: #bfbfbf !important;
            }

            /* Advanced search dialog form controls. */
            html[${searchAttribute}] .m-layer[node-type="outer"] .m-adv-search :is(dt, label) {
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] .m-layer[node-type="outer"] .m-adv-search :is(.txt, .select-arrow, .select-arrow input, .select-arrow select) {
                background-color: #282828 !important;
                color: #e7e7e7 !important;
                border-color: #454545 !important;
                box-shadow: none !important;
            }
            html[${searchAttribute}] .m-layer[node-type="outer"] .m-adv-search dd select {
                margin-right: 0 !important;
            }
            html[${searchAttribute}] .m-layer[node-type="outer"] .m-adv-search dl.time [type="text"] {
                border-radius: 6px !important;
            }
            html[${searchAttribute}] .m-layer[node-type="outer"] .m-adv-search .select-arrow :is(input, select):disabled,
            html[${searchAttribute}] .m-layer[node-type="outer"] .m-adv-search .select-arrow input[readonly] {
                color: #a9a9a9 !important;
            }
            html[${searchAttribute}] .m-layer[node-type="outer"] .m-adv-search .select-arrow .woo-button-icon {
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] .m-layer[node-type="outer"] .m-adv-search :is(input[type="radio"], input[type="checkbox"]) {
                accent-color: #ff8200;
            }
            html[${searchAttribute}] .m-layer[node-type="outer"] .m-adv-search select option {
                background-color: #282828;
                color: #e7e7e7;
            }
            html[${searchAttribute}] .m-layer[node-type="outer"] .m-adv-search [node-type="cancel"] {
                background-color: #2c2c2c !important;
                color: #e7e7e7 !important;
                border-color: #353535 !important;
            }
            html[${searchAttribute}] .m-layer[node-type="outer"] .m-adv-search [node-type="cancel"]:hover {
                background-color: #303030 !important;
            }

            /* AI search modules. */
            html[${searchAttribute}] .ai_module,
            html[${searchAttribute}] .zhisou_9000,
            html[${searchAttribute}] [class^="zhisou_title_"],
            html[${searchAttribute}] [class*=" zhisou_title_"],
            html[${searchAttribute}] .trust_item_tag,
            html[${searchAttribute}] .emoji-picker {
                background-color: #191919 !important;
                color: #e7e7e7 !important;
                border-color: #353535 !important;
            }
            /* AI search quick overview preview. */
            html[${searchAttribute}] .ai_module .summarize_preview_wrap {
                background-color: #191919 !important;
                color: #bfbfbf !important;
                border-color: #353535 !important;
            }
            html[${searchAttribute}] .ai_module .summarize_preview_wrap :is(.summarize_text_wrap, .deepseek_think_container, .summarize_text_content, .summarize_text_content p) {
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] .ai_module .summarize_preview_wrap .summarize_text_content strong {
                color: #e7e7e7 !important;
            }
            html[${searchAttribute}] .ai_module .summarize_preview_wrap code {
                background-color: #2c2c2c !important;
                color: #e7e7e7 !important;
                border-color: #454545 !important;
            }
            html[${searchAttribute}] .ai_module .summarize_preview_wrap .quoted-auth-child {
                background-color: #2c2c2c !important;
                color: #e7e7e7 !important;
                border-color: #454545 !important;
            }
            html[${searchAttribute}] .ai_module *,
            html[${searchAttribute}] .zhisou_module_9000 *,
            html[${searchAttribute}] .zhisou_9000 * {
                border-color: #353535;
            }
            html[${searchAttribute}] .ai_module,
            html[${searchAttribute}] .ai_module *,
            html[${searchAttribute}] .zhisou_module_9000,
            html[${searchAttribute}] .zhisou_module_9000 *,
            html[${searchAttribute}] .zhisou_9000,
            html[${searchAttribute}] .zhisou_9000 * {
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] .zhisou_9000_item_gray:hover,
            html[${searchAttribute}] .trust_item_tag:hover {
                background-color: #303030 !important;
            }
            /* AI answer embedded in the regular search result feed. */
            html[${searchAttribute}] #pl_feedlist_index [class^="zhisou_"],
            html[${searchAttribute}] #pl_feedlist_index [class*=" zhisou_"],
            html[${searchAttribute}] #pl_feedlist_index [class^="zhishou-"],
            html[${searchAttribute}] #pl_feedlist_index [class*=" zhishou-"],
            html[${searchAttribute}] #pl_feedlist_index .zhisou_text_container,
            html[${searchAttribute}] #pl_feedlist_index .fill_height_table {
                background-color: #191919 !important;
                color: #bfbfbf !important;
                border-color: #353535 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .zhisou_text_container *,
            html[${searchAttribute}] #pl_feedlist_index [class^="zhishou-"] *,
            html[${searchAttribute}] #pl_feedlist_index [class*=" zhishou-"] * {
                color: #bfbfbf !important;
                border-color: #353535 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .more_btn,
            html[${searchAttribute}] #pl_feedlist_index .more_btn .line {
                background-color: #191919 !important;
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .more_btn .line {
                background-color: #353535 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .more_btn_text {
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .more_btn:hover .more_btn_text {
                color: #ff8200 !important;
            }

            /* AI answer source tracing and credibility labels. */
            html[${searchAttribute}] #pl_feedlist_index :is(.zhisou_module_9000, .zhisou_9000, [class^="zhisou_"], [class*=" zhisou_"]) :is([class*="source"], [class*="refer"], [class*="trace"], [class*="cite"], [class*="credib"], [class*="trust"]) {
                background-color: #191919 !important;
                color: #bfbfbf !important;
                border-color: #353535 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index :is(.zhisou_module_9000, .zhisou_9000, [class^="zhisou_"], [class*=" zhisou_"]) :is([class*="source"], [class*="refer"], [class*="trace"], [class*="cite"], [class*="credib"], [class*="trust"]) * {
                color: #bfbfbf !important;
                border-color: #353535 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index :is(.zhisou_module_9000, .zhisou_9000, [class^="zhisou_"], [class*=" zhisou_"]) :is([class*="tag"], [class*="badge"], [class*="label"]) {
                background-color: #2c2c2c !important;
                color: #e7e7e7 !important;
                border-color: #454545 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .trust_item,
            html[${searchAttribute}] #pl_feedlist_index .trust_item_num_box,
            html[${searchAttribute}] #pl_feedlist_index .trust_item_tag_box {
                background-color: #353535 !important;
                color: #bfbfbf !important;
                border-color: #353535 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .trust_item_label,
            html[${searchAttribute}] #pl_feedlist_index .trust_item_num {
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .trust_item_tag {
                background-color: #2c2c2c !important;
                color: #e7e7e7 !important;
                border-color: #454545 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .trust_box {
                background-color: #353535 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .quoted-auth-child {
                background-color: #2c2c2c !important;
                color: #e7e7e7 !important;
                border-color: #454545 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .quoted-auth-child::before,
            html[${searchAttribute}] #pl_feedlist_index .quoted-auth-child::after {
                color: #e7e7e7 !important;
            }

            /* Right rail: hot topics and creator tools. */
            html[${searchAttribute}] #hot-band-container,
            html[${searchAttribute}] .hot-band-tabs-item,
            html[${searchAttribute}] .hot-band-tabs-item-active,
            html[${searchAttribute}] .wbpro-side {
                background-color: #191919 !important;
                color: #e7e7e7 !important;
                border-color: #353535 !important;
            }
            html[${searchAttribute}] #hot-band-container *,
            html[${searchAttribute}] .wbpro-side *,
            html[${searchAttribute}] .wbpro-side a {
                border-color: #353535;
            }
            html[${searchAttribute}] #hot-band-container :is(.hot-band-header-title, .hot-band-header-refresh, .hot-band-tabs-list-item-content-title),
            html[${searchAttribute}] .wbpro-side :is(.cla, .claa, .SideCard3_name_1Kc6g, .wbpro-side-opt) {
                color: #e7e7e7 !important;
            }
            html[${searchAttribute}] .wbpro-side .wbpro-side-card-3 :is(.cla, .claa, .SideCard3_name_1Kc6g, p):hover {
                color: #ff8200 !important;
            }
            html[${searchAttribute}] #hot-band-container .hot-band-tabs-item {
                background-color: #131313 !important;
            }
            html[${searchAttribute}] #hot-band-container .hot-band-tabs-item-active {
                background-color: #191919 !important;
                box-shadow: none !important;
            }
            html[${searchAttribute}] #hot-band-container .hot-band-tabs-list-item:hover {
                background-color: transparent !important;
            }
            html[${searchAttribute}] .wbpro-side :is(.wbpro-side-card-3, .wbpro-side-opt),
            html[${searchAttribute}] .wbpro-side :is(.wbpro-side-card-3, .wbpro-side-opt):hover {
                background-color: transparent !important;
            }
            html[${searchAttribute}] .wbpro-side .wbpro-side-opt,
            html[${searchAttribute}] .wbpro-side .wbpro-side-opt:hover {
                background-color: #131313 !important;
            }
            html[${searchAttribute}] .wbpro-side .wbpro-side-opt,
            html[${searchAttribute}] .wbpro-side .wbpro-side-opt:hover,
            html[${searchAttribute}] .wbpro-side .wbpro-side-opt :is(a, span) {
                color: #e7e7e7 !important;
            }
            html[${searchAttribute}] .wbpro-side .wbpro-side-opt :is(button, .woo-font, [class*="arrow"], [class*="icon"]),
            html[${searchAttribute}] .wbpro-side .wbpro-side-opt:hover :is(button, .woo-font, [class*="arrow"], [class*="icon"]) {
                background-color: transparent !important;
                color: #e7e7e7 !important;
                border-color: transparent !important;
                fill: #e7e7e7 !important;
            }
            html[${searchAttribute}] .wbpro-side .wbpro-side-opt :is(button, .woo-font, [class*="arrow"], [class*="icon"]) * {
                color: inherit !important;
                fill: inherit !important;
            }
            html[${searchAttribute}] .wbpro-side .wbpro-side-opt:hover :is(a, span, button, .woo-font, [class*="arrow"], [class*="icon"]),
            html[${searchAttribute}] .wbpro-side .wbpro-side-opt:hover :is(button, .woo-font, [class*="arrow"], [class*="icon"]) * {
                color: #ff8200 !important;
                fill: #ff8200 !important;
            }
            html[${searchAttribute}] #hot-band-container .hot-band-footer-link {
                background-color: #131313 !important;
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] #hot-band-container .hot-band-footer-link * {
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] #hot-band-container .hot-band-footer-link:hover {
                background-color: #131313 !important;
                color: #ff8200 !important;
            }
            html[${searchAttribute}] #hot-band-container .hot-band-footer-link:hover * {
                color: #ff8200 !important;
            }
            html[${searchAttribute}] #pl_right_side .card-user-c:hover,
            html[${searchAttribute}] #pl_right_side .card-interest .item:hover {
                background-color: #303030 !important;
                box-shadow: none !important;
            }
            html[${searchAttribute}] #pl_right_side .card-user-c:hover :is(.name, p),
            html[${searchAttribute}] #pl_right_side .card-interest .item:hover :is(.info, .info a, .info p, .info span, .info dt, .info dd) {
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] #pl_right_side .card-user-c:hover .woo-button-default {
                background-color: #282828 !important;
                color: #e7e7e7 !important;
                border-color: #454545 !important;
            }

            /* Result pagination and the deduplicated-results notice. */
            html[${searchAttribute}] #pl_feedlist_index .m-page2,
            html[${searchAttribute}] #pl_feedlist_index .m-error {
                background-color: #191919 !important;
                color: #bfbfbf !important;
                border-color: #353535 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .m-page2 :is(a, span, i),
            html[${searchAttribute}] #pl_feedlist_index .m-error {
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .m-page2 .page-list li > a:hover {
                background-color: #303030 !important;
                color: #e7e7e7 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .m-page2 .page-list li.cur > a {
                background-color: #2c2c2c !important;
                color: #ff8200 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .m-page2 .go-input {
                background-color: #282828 !important;
                color: #e7e7e7 !important;
                border-color: #454545 !important;
            }
            html[${searchAttribute}] #pl_feedlist_index .m-error a {
                color: #ff8200 !important;
            }

            /* Per-card overflow menu. */
            html[${searchAttribute}] #pl_feedlist_index ul[node-type="fl_menu_right"] {
                background-color: #191919 !important;
                border: 1px solid #353535 !important;
                border-radius: 10px !important;
                overflow: hidden !important;
                box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35) !important;
            }
            html[${searchAttribute}] #pl_feedlist_index ul[node-type="fl_menu_right"] li,
            html[${searchAttribute}] #pl_feedlist_index ul[node-type="fl_menu_right"] li a {
                background-color: transparent !important;
                color: #bfbfbf !important;
            }
            html[${searchAttribute}] #pl_feedlist_index ul[node-type="fl_menu_right"] li:hover,
            html[${searchAttribute}] #pl_feedlist_index ul[node-type="fl_menu_right"] li:hover a {
                background-color: #303030 !important;
                color: #e7e7e7 !important;
            }

            /* Shared interactive surfaces that otherwise retain their light hover fill. */
            html[${searchAttribute}] .woo-button-default,
            html[${searchAttribute}] .woo-button-line.woo-button-default,
            html[${searchAttribute}] .woo-input-wrap {
                background-color: #282828 !important;
                color: #e7e7e7 !important;
                border-color: #454545 !important;
            }
            html[${searchAttribute}] .woo-input-wrap input::placeholder,
            html[${searchAttribute}] input::placeholder,
            html[${searchAttribute}] textarea::placeholder {
                color: #8a8a8a !important;
            }
        `;
        (document.head || root).appendChild(searchStyle);
    }

    function setArticleTheme(root, enabled) {
        root.toggleAttribute(articleAttribute, enabled);
        if (!enabled || (articleStyle && articleStyle.isConnected)) return;

        articleStyle = document.createElement('style');
        articleStyle.textContent = `
            html[${articleAttribute}],
            html[${articleAttribute}] body,
            html[${articleAttribute}] #articleRoot,
            html[${articleAttribute}] .WB_miniblog_fb {
                background-color: #111111 !important;
                color: #e7e7e7 !important;
                color-scheme: dark;
            }
            html[${articleAttribute}] .WB_global_nav :is(.S_txt1, .S_ficon, .S_ficon_dis),
            html[${articleAttribute}] [node-type="sidebar"] .W_ficon {
                color: #e7e7e7 !important;
            }
            html[${articleAttribute}] .WB_global_nav :is(.S_spetxt, a:hover, a:hover .S_txt1, a:hover .S_ficon) {
                color: #eb7350 !important;
            }
            html[${articleAttribute}] .WB_global_nav :is(.gn_search .W_input, .gn_search_v2) {
                background-color: #282828 !important;
                border-color: #454545 !important;
                color: #e7e7e7 !important;
                box-shadow: none !important;
            }
            html[${articleAttribute}] .WB_global_nav .gn_search_v2 :is(.placeholder, .W_input) {
                background-color: transparent !important;
                color: #bfbfbf !important;
            }
            html[${articleAttribute}] .WB_global_nav :is(.gn_search .W_input:focus, .gn_clicked .W_input, .gn_clicked_v2) {
                background-color: #282828 !important;
                border-color: #eb7350 !important;
                color: #e7e7e7 !important;
            }
            html[${articleAttribute}] .WB_global_nav .gn_search .W_input::placeholder {
                color: #8a8a8a !important;
            }
            html[${articleAttribute}] .WB_global_nav .ficon_search {
                color: #bfbfbf !important;
            }
            html[${articleAttribute}] .WB_global_nav :is(.gn_search:focus-within, .gn_clicked) .ficon_search {
                color: #eb7350 !important;
            }
            html[${articleAttribute}] .WB_global_nav .gn_topmenulist {
                background-color: #191919 !important;
                border-color: #454545 !important;
                color: #e7e7e7 !important;
                box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45) !important;
            }
            html[${articleAttribute}] .WB_global_nav .gn_topmenulist :is(a, .S_txt1, .S_txt2) {
                color: #bfbfbf !important;
            }
            html[${articleAttribute}] .WB_global_nav :is(.gn_set, .gn_set_v2, .gn_login, .gn_topmenulist ul li.line) {
                border-color: #454545 !important;
            }
            html[${articleAttribute}] .WB_global_nav .gn_topmenulist ul li:hover,
            html[${articleAttribute}] .WB_global_nav .gn_topmenulist ul li a:hover {
                background-color: #303030 !important;
                color: #eb7350 !important;
            }
            html[${articleAttribute}] #articleRoot > .WB_miniblog_fb > div:first-child,
            html[${articleAttribute}] .WB_global_nav {
                background-color: #191919 !important;
                color: #bfbfbf !important;
                border-color: #353535 !important;
            }
            html[${articleAttribute}] #pl_common_footer,
            html[${articleAttribute}] .WB_footer.S_bg2,
            html[${articleAttribute}] #WB_footer_public {
                background-color: #191919 !important;
                color: #bfbfbf !important;
                border-color: #353535 !important;
            }
            html[${articleAttribute}] #pl_common_footer {
                width: 100vw !important;
                max-width: none !important;
                margin-left: calc(50% - 50vw) !important;
                background-color: #191919 !important;
            }
            html[${articleAttribute}] #plc_main .WB_cardwrap.S_bg2,
            html[${articleAttribute}] #plc_main .WB_artical,
            html[${articleAttribute}] #plc_main .artical_add_box,
            html[${articleAttribute}] #plc_main .PCD_counter_b,
            html[${articleAttribute}] #plc_main .otherlist,
            html[${articleAttribute}] #commonts_container {
                background-color: #191919 !important;
                color: #e7e7e7 !important;
                border-color: #353535 !important;
                box-shadow: none !important;
            }
            html[${articleAttribute}] #plc_main :is(.WB_cardwrap, .WB_artical, .artical_add_box, .PCD_counter_b, .otherlist, .WB_editor_iframe_word, .WB_editor_iframe_new, .main_editor, #commonts_container) * {
                border-color: #353535 !important;
            }
            html[${articleAttribute}] #plc_main .main_editor .title,
            html[${articleAttribute}] #plc_main .WB_editor_iframe_word,
            html[${articleAttribute}] #plc_main .WB_editor_iframe_word :is(p, section, span, strong),
            html[${articleAttribute}] #plc_main :is(.otherlist .title, .PCD_pictext_i, .artical_add_box, .PCD_counter_b),
            html[${articleAttribute}] #commonts_container :is(p, span, div, label) {
                color: #e7e7e7 !important;
            }
            html[${articleAttribute}] #plc_main :is(.authorinfo, .preface_v2, .authorinfo .time, .authorinfo .num, .WB_editor_iframe_word figcaption),
            html[${articleAttribute}] #commonts_container :is(.from, [class*="time"], [class*="meta"]) {
                color: #a9a9a9 !important;
            }
            html[${articleAttribute}] #plc_main :is(.WB_editor_iframe_word, .WB_editor_iframe_new) a,
            html[${articleAttribute}] #plc_main :is(.authorinfo, .otherlist, .PCD_counter_b, .artical_add_box) a,
            html[${articleAttribute}] #commonts_container a[href] {
                color: #eb7350 !important;
            }
            html[${articleAttribute}] #plc_main :is(.WB_editor_iframe_word, .WB_editor_iframe_new) a:hover,
            html[${articleAttribute}] #plc_main :is(.authorinfo, .otherlist, .PCD_counter_b, .artical_add_box) a:hover,
            html[${articleAttribute}] #commonts_container a[href]:hover {
                color: #eb7350 !important;
            }
            html[${articleAttribute}] #plc_main .authorinfo .W_icon_original {
                background-color: #131313 !important;
                border-color: #454545 !important;
                color: #eb7350 !important;
            }
            html[${articleAttribute}] #plc_main .artical_add_box .btn_line::before {
                background-image: linear-gradient(to bottom, rgba(25, 25, 25, 0), #191919) !important;
            }
            html[${articleAttribute}] #plc_main .artical_add_box .btn_line :is(.inner, .tips) {
                background-color: #191919 !important;
            }
            html[${articleAttribute}] #plc_main .artical_add_box .tips {
                color: #a9a9a9 !important;
            }
            html[${articleAttribute}] #plc_main .PCD_counter_b .title a,
            html[${articleAttribute}] #plc_main .PCD_counter_b .opt .W_btn_b {
                color: #e7e7e7 !important;
            }
            html[${articleAttribute}] #plc_main .PCD_counter_b .text a {
                color: #bfbfbf !important;
            }
            html[${articleAttribute}] #plc_main .PCD_counter_b :is(.title a, .text a, .opt .W_btn_b):hover {
                color: #eb7350 !important;
            }
            html[${articleAttribute}] #plc_main .PCD_counter_b,
            html[${articleAttribute}] #plc_main .PCD_counter_b :is(.WB_innerwrap, .userbox, .midbox) {
                background-color: #131313 !important;
            }
            html[${articleAttribute}] #plc_main .otherlist .pt_li {
                background-color: #191919 !important;
                border-color: #353535 !important;
            }
            html[${articleAttribute}] #plc_main .otherlist .pt_li .title a {
                color: #e7e7e7 !important;
            }
            html[${articleAttribute}] #plc_main .otherlist .pt_li .text {
                color: #bfbfbf !important;
            }
            html[${articleAttribute}] #plc_main .otherlist .pt_li .title a:hover {
                color: #eb7350 !important;
            }
            html[${articleAttribute}] #plc_main .special-column,
            html[${articleAttribute}] #plc_main .special-column :is(.special-title, .special-content) {
                background-color: #131313 !important;
                border-color: #353535 !important;
                color: #bfbfbf !important;
            }
            html[${articleAttribute}] #plc_main .special-column :is(.special-title, .special-content) a {
                color: #e7e7e7 !important;
            }
            html[${articleAttribute}] #plc_main .special-column .column-orange,
            html[${articleAttribute}] #plc_main .special-column a:not(.special-button-disable):hover {
                color: #eb7350 !important;
            }
            html[${articleAttribute}] #plc_main .special-column .special-total,
            html[${articleAttribute}] #plc_main .special-column .special-button-disable {
                color: #8a8a8a !important;
            }
            html[${articleAttribute}] #plc_main .special-column .special-content-line {
                background-color: #454545 !important;
            }
            html[${articleAttribute}] #plc_main .special-column .special-button {
                background-color: transparent !important;
                border-color: #bfbfbf !important;
                color: #e7e7e7 !important;
            }
            html[${articleAttribute}] #plc_main .special-column .special-button:not(.special-button-disable):hover {
                background-color: transparent !important;
                border-color: #eb7350 !important;
                color: #eb7350 !important;
            }
            html[${articleAttribute}] #plc_main .special-column .special-button-disable {
                border-color: #454545 !important;
                background-color: transparent !important;
            }
            html[${articleAttribute}] #plc_main .special-column svg path {
                stroke: #8a8a8a !important;
            }
            html[${articleAttribute}] #plc_main .specolumn_tit {
                background-color: #131313 !important;
                border-color: #353535 !important;
                color: #bfbfbf !important;
            }
            html[${articleAttribute}] #plc_main .specolumn_tit :is(.W_fl, .W_fr, .S_txt2) {
                color: #bfbfbf !important;
            }
            html[${articleAttribute}] #plc_main .specolumn_tit .S_link1,
            html[${articleAttribute}] #plc_main .specolumn_tit:hover .S_link1 {
                color: #eb7350 !important;
            }
            html[${articleAttribute}] #plc_main .specolumn_tit .W_ficon {
                color: #8a8a8a !important;
            }
            html[${articleAttribute}] #plc_main [data-weibo-article-light-surface] {
                background-color: #191919 !important;
                border-color: #454545 !important;
            }
            html[${articleAttribute}] #plc_main :is(pre, code, blockquote, table)[data-weibo-article-light-surface] {
                background-color: #2c2c2c !important;
            }
            html[${articleAttribute}] #plc_main [data-weibo-article-dark-text] {
                color: #e7e7e7 !important;
            }
            html[${articleAttribute}] #commonts_container :is(textarea, input, [contenteditable="true"], [data-weibo-comment-editor-surface]) {
                background-color: #282828 !important;
                color: #e7e7e7 !important;
                border-color: #454545 !important;
                box-shadow: none !important;
            }
            html[${articleAttribute}] #commonts_container [data-weibo-comment-light-surface]:not([data-weibo-comment-editor-surface]) {
                background-color: #191919 !important;
                border-color: #353535 !important;
                color: #bfbfbf !important;
                box-shadow: none !important;
            }
            html[${articleAttribute}] #commonts_container [data-weibo-comment-light-surface]:not([data-weibo-comment-editor-surface]) :is(p, span, div) {
                background-color: transparent !important;
                color: #bfbfbf !important;
            }
            html[${articleAttribute}] #commonts_container ._container_13iyx_6 > ._wrap_13iyx_11 > .woo-panel-main._wrap_sgxhe_2 {
                background-color: #191919 !important;
                border-color: #353535 !important;
                color: #bfbfbf !important;
                box-shadow: none !important;
            }
            html[${articleAttribute}] #commonts_container ._container_13iyx_6 > ._wrap_13iyx_11 > .woo-panel-main._wrap_sgxhe_2 :is(div, p, span) {
                background-color: transparent !important;
                color: #bfbfbf !important;
            }
            html[${articleAttribute}] #commonts_container ._mar2_1s7ta_12 .woo-tip-warn {
                background-color: #daeeff !important;
                color: #507daf !important;
                border-color: transparent !important;
            }
            html[${articleAttribute}] #commonts_container ._mar2_1s7ta_12 .woo-tip-warn :is(.woo-tip-text, .woo-tip-warnFill) {
                color: #507daf !important;
                fill: #507daf !important;
            }
            html[${articleAttribute}] #commonts_container .wbpro-form {
                background-color: #282828 !important;
                border-color: #454545 !important;
                box-shadow: none !important;
                outline: none !important;
            }
            html[${articleAttribute}] #commonts_container .wbpro-form:focus-within,
            html[${articleAttribute}] #commonts_container .wbpro-form.focus {
                background-color: #282828 !important;
                border-color: #eb7350 !important;
                box-shadow: none !important;
            }
            html[${articleAttribute}] #commonts_container .wbpro-form textarea {
                background-color: transparent !important;
                color: #e7e7e7 !important;
                border-color: transparent !important;
                box-shadow: none !important;
                outline: none !important;
            }
            html[${articleAttribute}] #commonts_container [class*="_count_"] {
                background-color: transparent !important;
                border-color: #454545 !important;
                color: #bfbfbf !important;
                box-shadow: none !important;
            }
            html[${articleAttribute}] #commonts_container [class*="_count_"] * {
                background-color: transparent !important;
                color: #bfbfbf !important;
            }
            html[${articleAttribute}] #commonts_container [class*="_box1_8w68g_"] {
                background-color: #191919 !important;
                border-color: #454545 !important;
                color: #e7e7e7 !important;
                box-shadow: 0 4px 14px rgba(0, 0, 0, 0.45) !important;
            }
            html[${articleAttribute}] #commonts_container [class*="_box1_8w68g_"] :is(.woo-pop, .woo-pop-main, .woo-pop-content, .woo-pop-inner, [class*="_tab_8w68g_"], [class*="_facebox1_8w68g_"], .wbpro-scrollbar) {
                background-color: #191919 !important;
                border-color: #454545 !important;
                color: #e7e7e7 !important;
            }
            html[${articleAttribute}] #commonts_container [class*="_tabtit_8w68g_"] {
                border-color: #454545 !important;
            }
            html[${articleAttribute}] #commonts_container [class*="_tabtit_8w68g_"] :is([class*="active"], [class*="cur"], [aria-selected="true"]) {
                border-color: #eb7350 !important;
                color: #eb7350 !important;
            }
            html[${articleAttribute}] #commonts_container [class*="_box1_8w68g_"] .wbpro-iconbed:hover {
                background-color: transparent !important;
            }
            html[${articleAttribute}] #commonts_container [class*="_box1_8w68g_"] .wbpro-scrollbar::-webkit-scrollbar-track {
                background-color: #191919 !important;
            }
            html[${articleAttribute}] #commonts_container [class*="_box1_8w68g_"] .wbpro-scrollbar::-webkit-scrollbar-thumb {
                background-color: #454545 !important;
            }
            html[${articleAttribute}] #commonts_container button:not([data-weibo-comment-submit]) {
                background-color: transparent !important;
                border-color: transparent !important;
                box-shadow: none !important;
                color: #bfbfbf !important;
            }
            html[${articleAttribute}] #commonts_container button[data-weibo-comment-submit],
            html[${articleAttribute}] #plc_main .W_btn_a,
            html[${articleAttribute}] #plc_main .W_btn_b {
                background-color: #2c2c2c !important;
                color: #e7e7e7 !important;
                border-color: #454545 !important;
            }
            html[${articleAttribute}] #commonts_container button[data-weibo-comment-submit]:hover,
            html[${articleAttribute}] #plc_main :is(.W_btn_a, .W_btn_b):hover {
                background-color: #303030 !important;
                color: #eb7350 !important;
            }
            html[${articleAttribute}] .woo-modal-wrap .woo-modal-mask {
                background-color: rgba(0, 0, 0, 0.72) !important;
            }
            html[${articleAttribute}] .woo-modal-wrap {
                --w-card-background: #191919;
                --w-input-background: #282828;
                --w-dividing-line: #353535;
                --w-main: #e7e7e7;
                --w-sub: #bfbfbf;
            }
            html[${articleAttribute}] .woo-modal-wrap :is(.woo-modal-main, .wbpro-layer, .woo-panel-main, .wbpro-list, .wbpro-list .list2) {
                background-color: #191919 !important;
                color: #e7e7e7 !important;
                border-color: #353535 !important;
            }
            html[${articleAttribute}] .woo-modal-wrap :is([class*="_initLoad_"], [class*="_loading_"], [class*="_empty_"]) {
                background-color: #191919 !important;
                color: #bfbfbf !important;
            }
            html[${articleAttribute}] .woo-modal-wrap :is(.wbpro-layer, .wbpro-list) * {
                border-color: #353535 !important;
            }
            html[${articleAttribute}] .woo-modal-wrap .wbpro-list :is(.list, .list2, .wbpro-tab3, [class*="text"], [class*="time"], [class*="from"]) {
                color: #bfbfbf !important;
            }
            html[${articleAttribute}] .woo-modal-wrap .wbpro-list a[href] {
                color: #eb7350 !important;
            }
            html[${articleAttribute}] .woo-modal-wrap .wbpro-list :is([class*="active"], [class*="cur"], [class*="selected"]) {
                color: #eb7350 !important;
            }
            html[${articleAttribute}] .woo-modal-wrap .wbpro-list :is(button, .wbpro-iconbed, .woo-font) {
                background-color: transparent !important;
                color: #bfbfbf !important;
            }
            html[${articleAttribute}] .woo-modal-wrap .wbpro-list :is(button, .wbpro-iconbed):hover {
                background-color: #303030 !important;
                color: #eb7350 !important;
            }
            html[${articleAttribute}] #WB_footer_public a {
                color: #bfbfbf !important;
            }
            html[${articleAttribute}] #WB_footer_public .footer_link,
            html[${articleAttribute}] #WB_footer_public > dl {
                background-color: #191919 !important;
            }
            html[${articleAttribute}] #WB_footer_public .footer_copy,
            html[${articleAttribute}] #WB_footer_public > div {
                background-color: #191919 !important;
            }
            html[${articleAttribute}] #WB_footer_public .other_link.S_bg1 {
                background-color: #191919 !important;
                border-color: #353535 !important;
            }
            html[${articleAttribute}] #WB_footer_public .other_link :is(p, span, a) {
                background-color: transparent !important;
                color: #bfbfbf !important;
            }
            html[${articleAttribute}] #WB_footer_public :is(dt, dd, p, span) {
                background-color: transparent !important;
                color: #bfbfbf !important;
            }
            html[${articleAttribute}] #WB_footer_public dt {
                color: #e7e7e7 !important;
            }
            html[${articleAttribute}] [node-type="sidebar"] :is(.W_gotop, .S_ficon_bg),
            html[${articleAttribute}] :is(.WB_webim, .WB_webim_fold, .WB_webim_wrap, .WB_webim .W_layer) {
                background-color: #353535 !important;
                border-color: #454545 !important;
                color: #bfbfbf !important;
            }
            html[${articleAttribute}] [node-type="sidebar"] :is(.W_gotop, .S_ficon_bg):hover,
            html[${articleAttribute}] :is(.WB_webim, .WB_webim_fold, .WB_webim_wrap) a:hover {
                background-color: #454545 !important;
                color: #eb7350 !important;
            }
            html[${articleAttribute}] #WB_footer_public a:hover {
                color: #eb7350 !important;
            }
        `;
        (document.head || root).appendChild(articleStyle);
    }

    function markUserFollowControls() {
        document.querySelectorAll('body.wbs-user .card-user-b .btn').forEach((container) => {
            const followed = /\u5df2\u5173\u6ce8/.test(container.textContent || '');
            container.toggleAttribute('data-weibo-followed', followed);
            container.querySelectorAll('button, a').forEach((control) => {
                control.toggleAttribute('data-weibo-followed', followed);
            });
        });
    }

    function markUserRegionPicker() {
        document.querySelectorAll('body.wbs-user ul').forEach((list) => {
            const labels = Array.from(list.querySelectorAll('a'), (link) => link.textContent.trim());
            if (!labels.includes('\u6240\u6709') || !labels.includes('\u5176\u4ed6') || labels.length < 20) return;
            list.parentElement?.setAttribute('data-weibo-region-picker', '');
        });
    }

    function markToutiaoArticleCards() {
        document.querySelectorAll('#pl_feedlist_index a[href*="/ttarticle"]').forEach((link) => {
            let surface = link.parentElement;
            for (let level = 0; surface && level < 5; level += 1, surface = surface.parentElement) {
                const match = getComputedStyle(surface).backgroundColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
                if (!match) continue;
                const channels = match.slice(1).map(Number);
                if (channels.every((channel) => channel >= 230)) {
                    surface.setAttribute('data-weibo-article-card', '');
                    break;
                }
            }
        });
    }

    function markTopicSearch() {
        document.body?.toggleAttribute('data-weibo-topic-search', location.pathname === '/topic');
    }

    function markPictureCards() {
        if (location.pathname !== '/pic') return;
        const feed = document.getElementById('pl_pic_feedlist');
        if (!feed) return;

        feed.querySelectorAll('*').forEach((element) => {
            const match = getComputedStyle(element).backgroundColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
            if (!match) return;
            const channels = match.slice(1).map(Number);
            if (channels.every((channel) => channel >= 230)) {
                element.setAttribute('data-weibo-picture-card', '');
            }
        });
    }

    function markArticleLightSurfaces() {
        if (!/^\/ttarticle\/p\/show(?:\/|$)/.test(location.pathname)) return;
        const getChannels = (color) => {
            const match = color.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
            return match ? match.slice(1).map(Number) : null;
        };
        const isLight = (color) => {
            const channels = getChannels(color);
            return channels && channels.every((channel) => channel >= 230);
        };
        const isNeutralDark = (color) => {
            const channels = getChannels(color);
            return channels && channels.every((channel) => channel <= 170);
        };

        document.querySelectorAll('#plc_main :is(.WB_editor_iframe_word, .WB_editor_iframe_new)').forEach((editor) => {
            const candidates = [
                editor,
                ...editor.querySelectorAll('p, h1, h2, h3, h4, h5, h6, div, span, font, strong, em, b, i, section, pre, code, blockquote, table')
            ];

            candidates.forEach((element) => {
                if (isLight(getComputedStyle(element).backgroundColor)) {
                    element.setAttribute('data-weibo-article-light-surface', '');
                }
            });
            candidates.forEach((element) => {
                const isInsideLightSurface = element.hasAttribute('data-weibo-article-light-surface')
                    || Boolean(element.parentElement?.closest('[data-weibo-article-light-surface]'));
                if (isInsideLightSurface && isNeutralDark(getComputedStyle(element).color)) {
                    element.setAttribute('data-weibo-article-dark-text', '');
                }
            });
        });
    }

    function markArticleCommentControls() {
        const comments = document.querySelector('#commonts_container');
        if (!comments) return;

        comments.querySelectorAll('button').forEach((button) => {
            button.toggleAttribute('data-weibo-comment-submit', (button.textContent || '').trim() === '\u8bc4\u8bba');
        });

        comments.querySelectorAll('div, textarea, input, [contenteditable="true"]').forEach((element) => {
            const style = getComputedStyle(element);
            const lightBackground = /rgba?\(\s*(2[3-5]\d)\s*,\s*(2[3-5]\d)\s*,\s*(2[3-5]\d)/.test(style.backgroundColor);
            const lightBorder = [style.borderTopColor, style.borderRightColor, style.borderBottomColor, style.borderLeftColor]
                .some((color) => /rgba?\(\s*(2[3-5]\d)\s*,\s*(2[3-5]\d)\s*,\s*(2[3-5]\d)/.test(color));
            const containsEditor = element.matches('textarea, input, [contenteditable="true"]') || element.querySelector('textarea, input, [contenteditable="true"]');
            if (lightBackground) {
                element.setAttribute('data-weibo-comment-light-surface', '');
            }
            if (containsEditor && (lightBackground || lightBorder)) {
                element.setAttribute('data-weibo-comment-editor-surface', '');
            }
        });
    }

    function repair() {
        pending = false;
        const root = document.documentElement;
        if (!root) return;

        const isSearchPage = location.hostname === 's.weibo.com';
        const theme = effectiveTheme();
        if (isSearchPage) {
            setPreload(root, false);
            setArticleTheme(root, false);
            markUserFollowControls();
            markUserRegionPicker();
            markToutiaoArticleCards();
            markTopicSearch();
            markPictureCards();
            setSearchTheme(root, theme === 'dark');
            return;
        }

        setSearchTheme(root, false);
        const isArticlePage = /^\/ttarticle\/p\/show(?:\/|$)/.test(location.pathname);
        if (isArticlePage) {
            setPreload(root, false);
            markArticleLightSurfaces();
            markArticleCommentControls();
            setArticleTheme(root, theme === 'dark');
            if (root.getAttribute('data-theme') !== theme) {
                root.setAttribute('data-theme', theme);
            }
            return;
        }

        setArticleTheme(root, false);
        if (!/^\/tv(?:\/|$)/.test(location.pathname)) {
            setPreload(root, false);
            if (root.getAttribute('data-theme') !== theme) {
                root.setAttribute('data-theme', theme);
            }
            return;
        }

        const currentTheme = root.getAttribute('data-theme');
        setPreload(root, theme === 'dark');
        if (theme && currentTheme !== theme) {
            root.setAttribute('data-theme', theme);
        }
    }

    function scheduleRepair() {
        if (pending) return;
        pending = true;
        // Coalesce DOM updates before paint instead of waiting for another frame.
        queueMicrotask(repair);
    }

    // Covers delayed mounting, replaced navigation, and theme resets after routing.
    const observer = new MutationObserver(scheduleRepair);
    observer.observe(document, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['data-theme']
    });

    window.addEventListener('pageshow', scheduleRepair);
    window.addEventListener('popstate', scheduleRepair);
    document.addEventListener('visibilitychange', scheduleRepair);
    if (systemThemeQuery.addEventListener) {
        systemThemeQuery.addEventListener('change', scheduleRepair);
    } else {
        systemThemeQuery.addListener(scheduleRepair);
    }
    registerMenus();
    repair();
})();
