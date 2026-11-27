/**
 * 三方游戏批量进入测试
 *
 * 目的：登录后直达某厂商游戏列表页，依次点击该厂商所有游戏，
 *      判定每个游戏能否正常进入，批量输出成功/超时/错误清单。
 *
 * 流程：
 *   1. 登录成功后，直接拼接跳转 /game/allGames?categoryCode=...&vendorCode=...&categoryType=0
 *      （不处理首页及各类活动弹窗，登录时需传 skipPostPopups: true）
 *   2. 监听该页面自动发出的 /api/Game/GetSubGamePageList 响应，拿 data.totalCount 作为总游戏数
 *   3. 依次点击第 1..totalCount 个游戏：
 *        - 卡片数量不够时先滚动 .gameListGrid__container 加载更多
 *        - 点击后最长等待 2 分钟，期间：
 *            - 若检测到画面内 canvas 有内容 → 判定成功
 *            - 若检测到 403/500 等错误页文案 → 立即判定失败，不必等满超时
 *            - 若检测到被弹回登录页（账号会话掉线）→ 调用 options.relogin 重新登录后
 *              重跑本局，不计入结果；重登仍失败（或未配置 relogin）才判定失败
 *            - 超时仍未出现画面 → 判定失败（超时）
 *        - 成功：等待 3 秒后返回列表页，继续下一个
 *        - 失败（超时/错误）：截图保存为 {vendor}_{index}.png，再返回列表页
 *   4. 全部跑完后，写入 JSON 结果汇总清单
 *
 * 已知环境细节（来自真实探查 JDB 厂商）：
 *   - 点击游戏是【同页路由跳转】，不会打开新标签页（/game/allGames → /game/iframe?url=...）
 *     但仍保留“标签页数量兜底”逻辑，防止其他厂商行为不同导致标签页暴涨卡死
 *   - 游戏画面在【两层嵌套 iframe】内，canvas 可能同时出现在外层容器和最内层
 *   - 可滚动容器是 .gameListGrid__container，而不是 .game-grid
 *   - 返回优先用 page.goBack()（同页路由跳转，后退最可靠），
 *     失败再尝试点击左上角返回按钮（svg，约 18,18 坐标），最后兜底直接重新 goto 列表页
 */

import fs from 'fs';
import path from 'path';
import { inspectGameFrame } from './game-play.js';

const GAME_CARD_SELECTOR = '.game-card';
const SCROLL_CONTAINER_SELECTOR = '.gameListGrid__container';
const SUB_GAME_API = '/api/Game/GetSubGamePageList';

// 游戏启动相关接口：返回业务错误码（code !== 0）即可确定这局游戏打不开，
// 不必等画面渲染超时。实测 GameBox/Ezugi 类厂商会在此返回
// {code:326, msg:"Failed to get third-party login address"}（测试账号/
// 后端对接该厂商的问题，不是前端渲染时序问题，reload 页面也无法解决）。
const GAME_LAUNCH_API_PATTERNS = [/\/api\/ThirdGame\//i, /\/api\/Game\/(Start|Launch|GetGameUrl)/i];

const ERROR_TEXT_PATTERNS = [
    /\b403\b/,
    /\b500\b/,
    /\b502\b/,
    /\b503\b/,
    /forbidden/i,
    /internal server error/i,
    /bad gateway/i,
    /service unavailable/i,
    /page not found/i,
    // 三方游戏自身的业务级不可用提示（实测 Playtech 真人视讯类会弹出此类提示，
    // 壳子本身加载成功、但具体这一局游戏不可玩）——应立即判定失败，不必等满超时
    /currently unavailable/i,
    /game is unavailable/i,
    /maintenance/i,
];

/**
 * 滚动列表容器，直到卡片数量达到 targetCount，或连续多次滚动无新增（视为已到底）
 *
 * 关键细节（实测验证得出）：
 * 列表是 Vant 的 <van-list> 无限加载组件，依据「滚动事件触发时与底部的距离」判断是否加载下一页。
 * 一次性大步长 scrollBy（如 1200px）不会被正确识别为「已接近底部」，必须像真实用户一样
 * 小步、多次滚动——配合派发 scroll 事件，能稳定触发下一页请求。
 *
 * 步长（实测验证）：固定「卡片高度 × 2」在实测环境下是精确执行的（无 CSS 缩放干扰），
 * 但当目标游戏在列表很靠后时，仍要滚很多轮才能凑够卡片数——真正的瓶颈不是步长本身，
 * 而是「滚到当前已加载内容的底部后，还要等后端分页接口返回下一页数据」这段等待期：
 * 之前固定 waitAfterScroll 傻等再重试，命中「数据还没回来」时会反复派发「空滚动」
 * （已到底部、remaining<=0，没有真实位移），肉眼看起来像卡顿、小碎步。
 * 因此优化为：① 步长提高到「接近一屏」（clientHeight 的 80%，下限仍保留 3 倍卡片高度，
 * 兼顾小屏设备），单次有效滚动能跨越更大范围；② 一旦检测到已触底，直接等一次分页接口
 * 响应（而不是固定时间轮询），响应到达立刻继续，减少无效等待。
 *
 * 「最后一次滚动」的边界处理：
 * 步长不能无脑地按固定值累加，需按「剩余可滚动距离」裁剪，避免滚过头；
 * 当已经滚到容器底部（remaining <= 0）时，不再执行真实位移，只派发一次 scroll 事件
 * 兜底触发组件的检测逻辑（新内容到达后 scrollHeight 会变大，下一轮循环会重新计算 remaining）。
 */
export async function ensureCardCount(page, targetCount, options = {}) {
    const { maxAttempts = 40, waitAfterScroll = 500, noGrowthLimit = 6, apiWaitTimeout = 4000 } = options;

    let noGrowthStreak = 0;
    let current = await page.locator(GAME_CARD_SELECTOR).count().catch(() => 0);

    for (let i = 0; i < maxAttempts && current < targetCount; i++) {
        const scrollInfo = await page.evaluate((selector) => {
            const scroller = document.querySelector(selector);
            if (!scroller) {
                window.scrollBy(0, 400);
                window.dispatchEvent(new Event('scroll'));
                return { reachedBottom: false };
            }

            const cardEl = scroller.querySelector('.game-card');
            const cardHeight = cardEl ? Math.round(cardEl.getBoundingClientRect().height) : 150;
            // 接近一屏的步长：比固定 2 倍卡片高度能大幅减少触发下一页加载所需的滚动轮次
            const stepSize = Math.max(cardHeight * 3, Math.round(scroller.clientHeight * 0.8));

            // 剩余可滚动距离：避免最后一次滚动滚过头
            const remaining = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
            const step = remaining > 0 ? Math.min(stepSize, remaining) : 0;

            if (step > 0) {
                scroller.scrollBy(0, step);
            }
            // 即使已到底部（无需真实位移），也派发一次 scroll 事件，
            // 让组件基于当前 scrollTop/scrollHeight/clientHeight 重新判断是否该加载下一页。
            scroller.dispatchEvent(new Event('scroll'));
            window.dispatchEvent(new Event('scroll'));

            return { reachedBottom: remaining <= 0 };
        }, SCROLL_CONTAINER_SELECTOR).catch(() => ({ reachedBottom: false }));

        // 已触底、正等下一页数据：直接等一次分页接口响应，而不是固定时间后盲目重试
        // （命中「数据还没回来」时，固定轮询会反复派发无效的空滚动，白白浪费等待时间）。
        if (scrollInfo.reachedBottom) {
            await page.waitForResponse(
                (resp) => resp.url().includes(SUB_GAME_API),
                { timeout: apiWaitTimeout }
            ).catch(() => {});
        }

        await page.waitForTimeout(waitAfterScroll);

        const after = await page.locator(GAME_CARD_SELECTOR).count().catch(() => current);
        if (after > current) {
            noGrowthStreak = 0;
        } else {
            noGrowthStreak++;
            if (noGrowthStreak >= noGrowthLimit) break;
        }
        current = after;
    }

    return current;
}

/**
 * 检测所有 frame 内是否有「真正在播放」的 <video>（真人视讯类厂商，如 Playtech，
 * 画面是视频流而非 canvas；不能只判断标签存在，必须确认已经有真实尺寸/已就绪，
 * 否则一个空壳 <video readyState=0> 也会被误判为成功）。
 */
async function hasPlayingVideo(page) {
    const frames = page.frames().filter(f => f !== page.mainFrame());
    for (const frame of frames) {
        try {
            const found = await frame.evaluate(() => {
                return Array.from(document.querySelectorAll('video')).some(
                    v => v.videoWidth > 0 && v.videoHeight > 0 && v.readyState >= 2
                );
            });
            if (found) return true;
        } catch { /* frame 可能已销毁 */ }
    }
    return false;
}

/**
 * 检测当前是否已被弹回登录页（账号会话掉线）
 *
 * 真实案例（实测 BGaming 306 个游戏全量批跑）：跑到第 274 个游戏时，测试账号
 * 的登录会话在长时间运行（约 3 小时+）后掉线，页面被重定向回登录表单；
 * 但 inspectGameFrame 永远找不到 canvas（因为根本没有游戏 iframe 了），
 * detectErrorPage 也匹配不到 403/500 这类关键词（登录页不是错误页），
 * 于是从这一刻起，后面所有游戏全部陪等满 120 秒才被误判为「超时」——
 * 实际上它们根本没有被真正测试到。
 *
 * 复用 auth.js login() 里验证登录页用的同一个选择器（已实测验证过，
 * 比自己猜测页面文案更可靠）。
 */
async function isOnLoginPage(page) {
    return await page.locator('[data-testid="form-input-userName"]')
        .isVisible({ timeout: 300 })
        .catch(() => false);
}

/**
 * 检测当前是否落在错误页（403/500 等），用于「快速失败」判定
 *
 * 不复用 inspectGameFrame 的 bodyText（它只截取前 120 字符，用于日志展示足够，
 * 但像 Playtech 这种大厅页顶部文字很长、错误弹窗在后面的情况，120 字符早就被
 * 截断漏掉了）——这里自己完整提取每个 frame 的 innerText，不做截断。
 */
async function detectErrorPage(page) {
    const frames = [page.mainFrame(), ...page.frames().filter(f => f !== page.mainFrame())];

    for (const frame of frames) {
        try {
            const text = await frame.evaluate(() => document.body?.innerText || '');
            if (text && ERROR_TEXT_PATTERNS.some(p => p.test(text))) {
                // 只截取命中错误关键词开始往后的片段用于展示（不往前多切，避免带上
                // 前一段无关文字的尾巴）；换行替换成 | ，保证 detail 是单行、日志里好读
                const hit = ERROR_TEXT_PATTERNS.find(p => p.test(text));
                const m = text.match(hit);
                const idx = m ? m.index : 0;
                const snippet = text.slice(idx, idx + 120).replace(/\n/g, ' | ');
                return { isError: true, text: snippet };
            }
        } catch { /* frame 可能已销毁，跳过 */ }
    }

    return { isError: false };
}

/**
 * 点击游戏后，轮询判定本局结果：
 *   success         — canvas 或 video 有内容
 *   error           — 命中 403/500 等错误文案，或游戏启动 API 返回业务错误码（立即返回，不等待剩余超时）
 *   session_expired — 被弹回登录页，账号会话已掉线（立即返回，不等待剩余超时）
 *   timeout         — 等满 timeout 仍未出现画面
 *
 * @param {object} [apiErrorRef] 可变引用对象 { value: {url, code, msg} | null }，由调用方在
 *   点击游戏前注册的 response 监听器填充；一旦命中游戏启动接口的业务错误码，立即短路返回，
 *   不必等画面渲染超时（这类错误来自后端/第三方对接问题，不是前端渲染时序问题）。
 */
export async function waitForGameEnterResult(page, options = {}) {
    const { timeout = 120000, pollInterval = 1500, apiErrorRef = null } = options;
    const startedAt = Date.now();
    const deadline = startedAt + timeout;

    while (Date.now() < deadline) {
        if (!page || page.isClosed()) {
            return { status: 'error', elapsedMs: Date.now() - startedAt, detail: '页面已关闭' };
        }

        if (apiErrorRef?.value) {
            const { url, code, msg } = apiErrorRef.value;
            return { status: 'error', elapsedMs: Date.now() - startedAt, detail: `API错误[${code}] ${msg} (${url})`.slice(0, 160) };
        }

        if (await isOnLoginPage(page)) {
            return { status: 'session_expired', elapsedMs: Date.now() - startedAt, detail: '账号会话已掉线，被弹回登录页' };
        }

        const errCheck = await detectErrorPage(page);
        if (errCheck.isError) {
            return { status: 'error', elapsedMs: Date.now() - startedAt, detail: errCheck.text.slice(0, 120) };
        }

        const snap = await inspectGameFrame(page);
        const hasValidCanvas = snap.canvasCount > 0 && snap.canvasSizes.some(s => {
            const [w, h] = s.split('x').map(Number);
            return w > 0 && h > 0;
        });

        if (hasValidCanvas) {
            return { status: 'success', elapsedMs: Date.now() - startedAt, detail: `canvas:${snap.canvasSizes.join(',')}` };
        }

        // canvas 判定标准只覆盖电子老虎机类（JDB 等）；真人视讯类厂商（如 Playtech）
        // 画面是 <video> 流媒体，必须单独检测，否则永远判定超时
        if (await hasPlayingVideo(page)) {
            return { status: 'success', elapsedMs: Date.now() - startedAt, detail: 'video:playing' };
        }

        await page.waitForTimeout(pollInterval);
    }

    return { status: 'timeout', elapsedMs: Date.now() - startedAt, detail: '超时未检测到游戏画面' };
}

/**
 * 标签页数量兜底：发现多开了标签页就立即关闭多余的，只保留 keepPage
 */
export async function closeExtraTabs(context, keepPage) {
    const pages = context.pages();
    if (pages.length <= 1) return;

    for (const p of pages) {
        if (p !== keepPage && !p.isClosed()) {
            await p.close().catch(() => {});
        }
    }
}

/**
 * 返回游戏列表页：优先 goBack（同页路由跳转最可靠），
 * 失败则尝试点击左上角返回按钮，最后兜底直接重新导航到列表页 URL
 */
export async function goBackToGameList(page, options = {}) {
    const { listUrl, isOnListUrl = () => page.url().includes('/game/allGames') } = options;

    if (isOnListUrl()) return { success: true, method: '已在列表页' };

    try {
        await page.goBack({ waitUntil: 'load', timeout: 8000 });
        await page.waitForTimeout(800);
        if (isOnListUrl()) return { success: true, method: 'page.goBack()' };
    } catch { /* 忽略，走下一策略 */ }

    try {
        const candidates = await page.evaluate(() => {
            return Array.from(document.querySelectorAll('svg'))
                .map(el => {
                    const r = el.getBoundingClientRect();
                    return { x: r.x, y: r.y, w: r.width, h: r.height };
                })
                .filter(c => c.w > 0 && c.h > 0 && c.x < 60 && c.y < 60);
        });

        if (candidates.length > 0) {
            const c = candidates[0];
            await page.mouse.click(c.x + c.w / 2, c.y + c.h / 2);
            await page.waitForTimeout(1000);
            if (isOnListUrl()) return { success: true, method: '左上角返回按钮' };
        }
    } catch { /* 忽略，走最终兜底 */ }

    if (listUrl) {
        await page.goto(listUrl, { waitUntil: 'load', timeout: 30000 }).catch(() => {});
        await page.waitForTimeout(600);
    }

    return { success: isOnListUrl(), method: '直接导航兜底' };
}

/**
 * 主流程：批量进入某厂商全部游戏，返回结果汇总对象（同时写入 JSON 文件）
 *
 * @param {import('playwright').Page} page
 * @param {object} options
 * @param {string} options.vendorCode      厂商代码，如 'JDB'
 * @param {string} options.baseUrl         版面地址，如 https://arplatsaassit4.club
 * @param {string} [options.categoryCode]  分类 code，默认探查得到的 Slots 分类
 * @param {number} [options.categoryType]  默认 0
 * @param {number} [options.gameTimeout]   单局最长等待（ms），默认 2 分钟
 * @param {number} [options.afterSuccessWait] 成功后等待多久再返回（ms），默认 3000
 * @param {string} options.screenshotDir   失败截图保存目录
 * @param {string} options.resultJsonPath  结果汇总 JSON 路径
 * @param {Function} [options.relogin]     账号掉线时的重新登录回调：async () => boolean（成功返回 true）。
 *   调用方需在回调内先重置自己 AuthHelper 实例的 isLoggedIn 标记再调用 login()，
 *   否则 login() 会误以为「已登录」直接跳过，形同虚设。不传则掉线后直接判定失败，不重试。
 * @param {number} [options.maxReloginRetries] 单局游戏最多因掉线重登的次数，默认 2
 *   （避免重登本身也失败时死循环——如账号被封禁，无论重试多少次都登不回去）。
 */
export async function runVendorBatchEntry(page, options) {
    const {
        vendorCode,
        baseUrl,
        categoryCode = 'C202505280607593192',
        categoryType = 0,
        gameTimeout = 120000,
        afterSuccessWait = 3000,
        screenshotDir,
        resultJsonPath,
        limit = 0, // 调试用：>0 时只跑前 limit 个游戏，0 表示跑全部
        relogin = null,
        maxReloginRetries = 2,
    } = options;

    if (!vendorCode) throw new Error('缺少必填参数 vendorCode');
    if (!baseUrl) throw new Error('缺少必填参数 baseUrl');
    if (!screenshotDir) throw new Error('缺少必填参数 screenshotDir');
    if (!resultJsonPath) throw new Error('缺少必填参数 resultJsonPath');

    const context = page.context();
    const listUrl = `${baseUrl}/game/allGames?categoryCode=${categoryCode}&vendorCode=${vendorCode}&categoryType=${categoryType}`;

    let subGameResp = null;
    const seenGameIds = new Set();
    const gameMetaInOrder = [];

    const respHandler = async (resp) => {
        if (!resp.url().includes(SUB_GAME_API)) return;
        try {
            const json = await resp.json();
            if (!subGameResp) subGameResp = json;

            const list = json?.data?.list;
            if (Array.isArray(list)) {
                for (const g of list) {
                    if (g?.gameId != null && !seenGameIds.has(g.gameId)) {
                        seenGameIds.add(g.gameId);
                        gameMetaInOrder.push(g);
                    }
                }
            }
        } catch { /* 忽略非 JSON / 解析失败的响应 */ }
    };
    page.on('response', respHandler);

    console.log(`\n🎯 导航到厂商游戏列表: ${listUrl}`);
    await page.goto(listUrl, { waitUntil: 'load', timeout: 30000 })
        .catch(e => console.log(`   goto 异常: ${e.message.split('\n')[0]}`));
    await page.waitForTimeout(4000);

    if (!subGameResp || !subGameResp.data) {
        page.off('response', respHandler);
        throw new Error(`未捕获到 ${SUB_GAME_API} 响应，无法确定厂商 ${vendorCode} 的游戏总数`);
    }

    // respHandler 是异步回调，subGameResp 已赋值不代表 gameMetaInOrder 同一时刻
    // 也填充完毕（同一响应体的 JSON 解析仍在进行中）；主动轮询等一下，
    // 避免下面的卡片校验因为「还没来得及比对」而被错误跳过。
    for (let i = 0; i < 15 && gameMetaInOrder.length === 0; i++) {
        await page.waitForTimeout(300);
    }

    // 校验页面是否真的渲染出了该厂商的游戏网格，而不是「选厂商」的默认导航视图。
    // 实测发现：用 page.goto() 直接深链接整页加载时，SPA 应用某些全局状态偶发
    // 尚未就绪，会渲染出错误的默认视图（卡片文本是占位游戏名，如 "Fortune Tiger"，
    // 与 API 实际返回的游戏列表完全对不上——这个文本是真实 DOM 内容，不是图片
    // alt，所以用卡片整体 innerText 比对，不依赖图片懒加载是否完成）；
    // 此时 reload 一次即可（应用已完整初始化过，不会重复踩坑）。
    const expectedNames = gameMetaInOrder.map(g => g?.gameName).filter(Boolean);
    if (expectedNames.length > 0) {
        const checkCardsMatch = async () => {
            const firstText = await page.locator(GAME_CARD_SELECTOR).first().innerText().catch(() => '');
            const matched = !!firstText && expectedNames.some(name => firstText.includes(name));
            return { firstText, matched };
        };

        let { firstText, matched } = await checkCardsMatch();

        if (!matched) {
            console.log(`   ⚠️ 首屏卡片文本（"${firstText.slice(0, 30)}"）与 API 返回的游戏列表对不上，疑似渲染状态未就绪，reload 重试一次...`);
            await page.reload({ waitUntil: 'load', timeout: 30000 }).catch(() => {});
            await page.waitForTimeout(4000);

            const after = await checkCardsMatch();
            console.log(`   reload 后${after.matched ? '✅ 已恢复正常' : `⚠️ 仍未恢复（首卡文本："${after.firstText.slice(0, 30)}"），继续执行`}`);
        }
    } else {
        console.log('   ⚠️ 等待 3s 后仍未拿到任何游戏元数据，跳过卡片校验（可能是接口确实慢，继续走正常流程）');
    }

    const realTotalCount = subGameResp.data.totalCount || 0;
    const totalCount = limit > 0 ? Math.min(limit, realTotalCount) : realTotalCount;
    console.log(`📊 厂商 ${vendorCode} 共有 ${realTotalCount} 个游戏${limit > 0 ? `，本次限跑前 ${totalCount} 个（调试模式）` : ''}，开始批量进入测试\n`);

    if (totalCount === 0) {
        page.off('response', respHandler);
        throw new Error(`厂商 ${vendorCode} 游戏总数为 0`);
    }

    fs.mkdirSync(screenshotDir, { recursive: true });

    const results = [];

    for (let i = 1; i <= totalCount; i++) {
        const label = `${vendorCode.toLowerCase()}_${i}`;
        const startedAt = Date.now();
        console.log(`────────── [${i}/${totalCount}] ${label} ──────────`);

        try {
            let judge = null;
            let reloginAttempts = 0;

            // 内层循环：命中账号掉线（session_expired）时，重新登录后重试本局，
            // 不计入 results——确保这一局真正被测过，而不是陪跑 120 秒后误判为失败。
            // 真实案例见 isOnLoginPage 注释：BGaming 306 个游戏批跑到第 274 个时
            // 账号掉线，之后 33 个游戏全部无意义地等满超时。
            while (true) {
                if (!page.url().includes('/game/allGames')) {
                    await page.goto(listUrl, { waitUntil: 'load', timeout: 30000 }).catch(() => {});
                    await page.waitForTimeout(1200);
                }

                // 进列表页前先确认不是因为掉线被弹回了登录页，否则 ensureCardCount
                // 会对着登录页空转到 noGrowthLimit 次才放弃，且会被误判为「卡片未加载出」
                // 而不是「账号掉线」，错失自动重登的机会。
                if (await isOnLoginPage(page)) {
                    judge = { status: 'session_expired', elapsedMs: Date.now() - startedAt, detail: '账号会话已掉线，进入列表页前即发现被弹回登录页' };
                } else {
                    await ensureCardCount(page, i);

                    const card = page.locator(GAME_CARD_SELECTOR).nth(i - 1);
                    if (await card.count().catch(() => 0) === 0) {
                        console.log(`   ⚠️ 未能加载出第 ${i} 个游戏卡片，判定失败`);
                        judge = { status: 'error', elapsedMs: Date.now() - startedAt, detail: '卡片未加载出' };
                    } else {
                        await card.scrollIntoViewIfNeeded().catch(() => {});

                        // 本轮游戏启动 API 错误监听：点击前注册，命中即可让 waitForGameEnterResult
                        // 立即短路判定失败，不必等满超时；本轮结束后立即注销，避免跨轮误判。
                        const apiErrorRef = { value: null };
                        const apiErrorHandler = async (resp) => {
                            const url = resp.url();
                            if (!GAME_LAUNCH_API_PATTERNS.some(p => p.test(url))) return;
                            try {
                                const json = await resp.json();
                                if (json && typeof json.code === 'number' && json.code !== 0 && !apiErrorRef.value) {
                                    apiErrorRef.value = { url, code: json.code, msg: json.msg || '' };
                                }
                            } catch { /* 忽略非 JSON 响应 */ }
                        };
                        page.on('response', apiErrorHandler);

                        let clickOk = true;
                        try {
                            await card.click({ timeout: 10000 });
                        } catch (e) {
                            console.log(`   点击异常: ${e.message.split('\n')[0]}`);
                            clickOk = false;
                        }

                        await closeExtraTabs(context, page);

                        // 点击本身都失败了，没必要再空等 2 分钟，直接判定失败
                        judge = clickOk
                            ? await waitForGameEnterResult(page, { timeout: gameTimeout, apiErrorRef })
                            : { status: 'error', elapsedMs: Date.now() - startedAt, detail: '点击游戏卡片失败' };

                        page.off('response', apiErrorHandler);
                    }
                }

                if (judge.status !== 'session_expired') break;

                if (!relogin || reloginAttempts >= maxReloginRetries) {
                    const reason = relogin ? `重登 ${maxReloginRetries} 次仍未恢复` : '未配置 relogin 回调，无法自动恢复';
                    console.log(`   🔴 账号已掉线（${reason}），判定本局失败`);
                    judge = { status: 'error', elapsedMs: Date.now() - startedAt, detail: `账号掉线：${reason}` };
                    break;
                }

                reloginAttempts++;
                console.log(`   🔑 检测到账号已掉线，尝试第 ${reloginAttempts}/${maxReloginRetries} 次重新登录后重跑本局...`);
                const reloginOk = await relogin().catch(e => {
                    console.log(`   ⚠️ 重新登录异常: ${e.message}`);
                    return false;
                });
                if (!reloginOk) {
                    console.log(`   🔴 重新登录失败，判定本局失败`);
                    judge = { status: 'error', elapsedMs: Date.now() - startedAt, detail: '账号掉线且重新登录失败' };
                    break;
                }
                console.log(`   ✅ 重新登录成功，重新导航回厂商列表页...`);
                await page.goto(listUrl, { waitUntil: 'load', timeout: 30000 }).catch(() => {});
                await page.waitForTimeout(1200);
                // 不 break：回到 while(true) 顶部重试本局
            }

            const elapsedSec = (judge.elapsedMs / 1000).toFixed(1);
            const meta = gameMetaInOrder[i - 1] || null;

            if (judge.status === 'success') {
                console.log(`   ✅ 成功进入游戏（${elapsedSec}s）${meta ? ` [${meta.gameName}]` : ''}`);
                await page.waitForTimeout(afterSuccessWait);
            } else {
                const icon = judge.status === 'error' ? '🔴' : '⏱️';
                console.log(`   ${icon} 判定失败(${judge.status})（${elapsedSec}s）${meta ? ` [${meta.gameName}]` : ''}: ${judge.detail}`);
                const shotPath = path.join(screenshotDir, `${label}.png`);
                await page.screenshot({ path: shotPath }).catch(() => {});
                console.log(`   📸 截图已保存: ${shotPath}`);
            }

            results.push({
                index: i,
                label,
                gameId: meta?.gameId ?? null,
                gameCode: meta?.gameCode ?? null,
                gameName: meta?.gameName ?? null,
                status: judge.status,
                elapsedMs: judge.elapsedMs,
                detail: judge.detail,
            });

            await goBackToGameList(page, { listUrl });

        } catch (e) {
            console.log(`   🔴 本轮异常: ${e.message}`);
            const shotPath = path.join(screenshotDir, `${label}.png`);
            await page.screenshot({ path: shotPath }).catch(() => {});
            results.push({
                index: i, label, gameId: null, gameName: null,
                status: 'error', elapsedMs: Date.now() - startedAt, detail: e.message
            });
            await page.goto(listUrl, { waitUntil: 'load', timeout: 30000 }).catch(() => {});
            await page.waitForTimeout(1200);
        }
    }

    page.off('response', respHandler);

    const summary = {
        vendor: vendorCode,
        categoryCode,
        realTotalCount,
        totalCount,
        successCount: results.filter(r => r.status === 'success').length,
        timeoutCount: results.filter(r => r.status === 'timeout').length,
        errorCount: results.filter(r => r.status === 'error').length,
        generatedAt: new Date().toISOString(),
        results,
    };

    fs.mkdirSync(path.dirname(resultJsonPath), { recursive: true });
    fs.writeFileSync(resultJsonPath, JSON.stringify(summary, null, 2), 'utf-8');

    console.log(`\n📄 结果汇总已写入: ${resultJsonPath}`);
    console.log(`   ✅ 成功: ${summary.successCount}  ⏱️ 超时: ${summary.timeoutCount}  🔴 错误: ${summary.errorCount}  / 共 ${totalCount}`);

    return summary;
}
