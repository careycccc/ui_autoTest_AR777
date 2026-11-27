/**
 * 三方游戏批量进入测试
 *
 * 单线程（一个账号一个厂商）：
 *   node src/vendor-batch-test.js <租户BRAND_NAME> <账号> <密码> <厂商代码>
 *   示例：node src/vendor-batch-test.js brand-3004 919918007800 qwer1234 Playtech
 *
 * 并发（多账号，每个账号固定对应一个厂商，同一租户下）：
 *   node src/vendor-batch-test-concurrent.js <租户> <账号1>:<密码1>:<厂商1> <账号2>:<密码2>:<厂商2> ...
 *   示例：node src/vendor-batch-test-concurrent.js brand-3004 919918007800:qwer1234:Playtech 2969033741:qwer1234:GameBox
 *
 * 核心逻辑见 scenarios/game/vendor-batch-entry.js
 *
 * 厂商代码的取值优先级：
 *   并发模式下由 ConcurrentRunner 把 { phone, password, areaCode, vendorCode } 显式挂到
 *   testCase.account（每个 worker 独立，互不覆盖）；单线程模式没有 account，
 *   回退读取进程级环境变量 VBT_VENDOR_CODE（此时只有一个账号，环境变量不会冲突）。
 *   —— 因此厂商代码必须在本函数体内部读取，不能放到模块顶层：
 *      模块只会被 import 一次，顶层常量对所有并发 worker 永远是同一个值。
 */

import { TestHooks } from '../src/utils/hooks.js';
import { dataConfig } from '../config.js';
import { runVendorBatchEntry } from '../scenarios/game/vendor-batch-entry.js';

export default async function (test) {
    const page = test.page;
    const hooks = new TestHooks(test);
    const account = test.account || null;

    const VENDOR_CODE = account?.vendorCode || process.env.VBT_VENDOR_CODE;
    const CATEGORY_CODE = account?.categoryCode || process.env.VBT_CATEGORY_CODE || 'C202505280607593192';
    const CATEGORY_TYPE = Number(process.env.VBT_CATEGORY_TYPE || 0);
    const GAME_TIMEOUT = Number(process.env.VBT_GAME_TIMEOUT || 120000);
    const AFTER_SUCCESS_WAIT = Number(process.env.VBT_AFTER_SUCCESS_WAIT || 3000);
    const LIMIT = Number(process.env.VBT_LIMIT || 0); // 调试用：>0 时只跑前 N 个游戏

    test.beforeEach(async () => {
        hooks.setupNetworkFilter();

        // 并发错峰：多账号同一瞬间集中提交登录请求会被服务器限流
        // （实测报 "Requests are too frequent, Please try again later"），
        // 密码登录因此失败、被迫回退验证码登录，而验证码获取本身又可能
        // 因并发触发后台限流一并失败，导致整个账号直接登录失败退出。
        // account.loginDelayMs 由并发入口按账号顺序错开赋值，单线程模式下不存在。
        const delay = account?.loginDelayMs || 0;
        if (delay > 0) {
            console.log(`      ⏳ 并发错峰等待 ${delay}ms 后再登录...`);
            await page.waitForTimeout(delay);
        }

        // 关键：必须显式传 account 的 phone/password/areaCode，
        // 否则 login() 内部会 fallback 到模块级单例 dataConfig，
        // 并发时所有 worker 共享同一份值 → 全部登录成同一个账号，互相挤下线。
        const loginOptions = account
            ? { phone: account.phone, password: account.password, areaCode: account.areaCode, skipPostPopups: true }
            : { skipPostPopups: true };

        if (account) {
            console.log(`      👤 使用账号: ${account.phone}`);
        }

        const ok = await hooks.auth.login(loginOptions);
        if (!ok) throw new Error('登录失败');
    });

    test.test(`批量进入厂商 ${VENDOR_CODE} 的全部游戏`, async () => {
        if (!VENDOR_CODE) {
            throw new Error('缺少厂商代码：并发模式请在账号参数里带上 :厂商，单线程模式请设置 VBT_VENDOR_CODE 环境变量');
        }

        const vendorLower = VENDOR_CODE.toLowerCase();
        const screenshotDir = `./reports/vendor-batch/${vendorLower}/screenshots`;
        const resultJsonPath = `./reports/vendor-batch/${vendorLower}/${vendorLower}_result.json`;

        await runVendorBatchEntry(page, {
            vendorCode: VENDOR_CODE,
            baseUrl: dataConfig.url,
            categoryCode: CATEGORY_CODE,
            categoryType: CATEGORY_TYPE,
            gameTimeout: GAME_TIMEOUT,
            afterSuccessWait: AFTER_SUCCESS_WAIT,
            screenshotDir,
            resultJsonPath,
            limit: LIMIT,
            // 大批量跑（动辄几百个游戏、数小时）期间账号会话可能过期掉线，
            // 被弹回登录页后画面永远不会出现 canvas——若不自动重登，后面
            // 所有游戏都会陪等满超时、却根本没被真正测试到（实测 BGaming
            // 306 个游戏，掉线后连续 33 个全部误判为「超时」）。
            // 必须先重置 isLoggedIn 标记，否则 login() 会误以为「已登录」直接跳过。
            relogin: async () => {
                hooks.auth.isLoggedIn = false;
                const loginOptions = account
                    ? { phone: account.phone, password: account.password, areaCode: account.areaCode, skipPostPopups: true }
                    : { skipPostPopups: true };
                return await hooks.auth.login(loginOptions);
            },
        });
    });
}
