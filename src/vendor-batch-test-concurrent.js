// ============================================================
// 三方游戏批量进入测试 —— 并发版（多账号，一个账号对应一个厂商）
//
// 用法：
//   node src/vendor-batch-test-concurrent.js <租户> <账号1>:<密码1>:<厂商1> <账号2>:<密码2>:<厂商2> ... [选项]
//
// 示例：
//   node src/vendor-batch-test-concurrent.js brand-3004 919918007800:qwer1234:BGAMING 2969033741:qwer1234:ICG
//
// 选项：
//   --concurrency=N   最大并发数，默认 = 账号数（全部同时跑）
//   --headless        无头模式（默认有头，便于观察 canvas 渲染）
//
// 规则：
//   - 同一租户（BRAND_NAME）下，多个账号并发执行，每个账号固定对应一个厂商
//     （通过 testCase.account.vendorCode 显式注入，worker 间互不覆盖）
//   - 账号若为 12 位数字会自动拆分区号（如 918005199727 → 区号 91 + 8005199727）
//   - 固定 iPhone 17 Pro Max 尺寸
//
// 结果产出（按厂商名区分目录，互不覆盖）：
//   - 失败截图：reports/vendor-batch/{vendor}/screenshots/{vendor}_{序号}.png
//   - 汇总清单：reports/vendor-batch/{vendor}/{vendor}_result.json
// ============================================================

import config, { dataConfig } from '../config.js';
import path from 'path';
import { fileURLToPath } from 'url';
import { ConcurrentRunner } from './core/ConcurrentRunner.js';
import { normalizePhone } from './utils/account-loader.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

// 单个账号的异步故障不应终止整批测试（同 src/concurrent.js 的兜底）
process.on('unhandledRejection', (reason) => {
    const msg = reason?.message || String(reason);
    console.error(`⚠️  未处理的 Promise 拒绝（已记录，不中断并发）: ${msg.split('\n')[0]}`);
});

const argv = process.argv.slice(2);
const getArg = (name, fallback) => {
    const hit = argv.find(a => a.startsWith(`--${name}=`));
    return hit ? hit.split('=')[1] : fallback;
};

const headless = argv.includes('--headless');
const positional = argv.filter(a => !a.startsWith('--'));
const [brandArg, ...pairsArg] = positional;

if (!brandArg || pairsArg.length === 0) {
    console.error('\n❌ 参数不足。用法：');
    console.error('   node src/vendor-batch-test-concurrent.js <租户> <账号1>:<密码1>:<厂商1> <账号2>:<密码2>:<厂商2> ... [--concurrency=N] [--headless]\n');
    console.error('   示例：node src/vendor-batch-test-concurrent.js brand-3004 919918007800:qwer1234:Playtech 2969033741:qwer1234:GameBox\n');
    process.exit(1);
}

const BRAND_NAME = brandArg;
console.log(`\n🏢 当前版面: ${BRAND_NAME}`);

try {
    const { ConfigLoader } = await import('../core/config-loader.js');
    const configLoader = new ConfigLoader(BRAND_NAME);
    await configLoader.load();
    dataConfig.url = configLoader.getBaseURL();
    const loginConfig = configLoader.getLoginConfig();
    dataConfig.areaCodeData = loginConfig.area_code;
    console.log(`📍 版面地址: ${dataConfig.url}`);
} catch (error) {
    console.warn(`⚠️  无法加载版面配置: ${error.message}`);
    console.warn(`   将使用 config.js 中的默认配置`);
}

// 登录错峰间隔（毫秒）：按账号顺序依次延迟 0, STAGGER, 2*STAGGER ...
// 避免并发账号同一瞬间集中提交登录请求触发服务器限流
// （实测会报 "Requests are too frequent, Please try again later"）。
const LOGIN_STAGGER_MS = parseInt(getArg('login-stagger', '4000'), 10);

// 解析 "账号:密码:厂商" 三元组，每个账号固定对应一个厂商
const accounts = pairsArg.map((pairStr, idx) => {
    const parts = pairStr.split(':');
    if (parts.length !== 3) {
        console.error(`\n❌ 第 ${idx + 1} 个账号参数格式错误（应为 账号:密码:厂商）: "${pairStr}"\n`);
        process.exit(1);
    }
    const [accountRaw, password, vendorCode] = parts;
    const { phone, areaCode } = normalizePhone(accountRaw, dataConfig.areaCodeData);
    return {
        phone, password, areaCode, vendorCode,
        device: 'iphone17promax',
        loginDelayMs: idx * LOGIN_STAGGER_MS,
    };
});

const concurrency = parseInt(getArg('concurrency', String(accounts.length)), 10);

config.debug = false;
config.report.screenshots = true;
config.screenshot.onStep = false;
config.screenshot.onError = true;

const testFile = path.join(rootDir, 'tests', 'vendor-batch-test.test.js');

console.log('\n🧪 三方游戏批量进入测试 - 并发模式');
console.log('══════════════════════════════════════════');
console.log(`🏢 测试版面: ${BRAND_NAME}`);
console.log(`👥 账号数量: ${accounts.length}`);
console.log(`⚡ 并发数量: ${concurrency}`);
console.log(`🖥️  运行模式: ${headless ? '无头' : '有头'}`);
accounts.forEach((a, i) => console.log(`   [${i + 1}] 区号${a.areaCode}-${a.phone} → 厂商 ${a.vendorCode}（登录错峰延迟 ${a.loginDelayMs}ms）`));
console.log('══════════════════════════════════════════\n');

try {
    const runner = new ConcurrentRunner(config, rootDir, { concurrency, headless });
    const results = await runner.runConcurrent(testFile, accounts);

    console.log('\n══════════════════════════════════════════');
    console.log('📊 并发测试结果');
    console.log('──────────────────────────────────────────');
    console.log(`✅ 通过: ${results.passed}`);
    console.log(`❌ 失败: ${results.failed}`);
    console.log(`⏱️  耗时: ${(results.duration / 1000).toFixed(2)}s`);
    console.log('══════════════════════════════════════════');
    console.log(`\n📄 测试报告:\n   ${results.reportPath}\n`);

    accounts.forEach(a => {
        const v = a.vendorCode.toLowerCase();
        console.log(`📄 ${a.vendorCode} 汇总清单: reports/vendor-batch/${v}/${v}_result.json`);
    });
    console.log('');

    process.exit(results.failed > 0 ? 1 : 0);
} catch (error) {
    console.error('\n❌ 并发测试运行失败:', error.message);
    console.error(error.stack);
    process.exit(1);
}
