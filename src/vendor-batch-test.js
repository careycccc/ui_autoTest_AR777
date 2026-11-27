/**
 * 三方游戏批量进入测试 —— 独立入口
 *
 * 执行命令：
 *   node src/vendor-batch-test.js <租户BRAND_NAME> <账号> <密码> <厂商代码> [分类code]
 *
 * 示例：
 *   node src/vendor-batch-test.js brand-3004 919918007800 qwer1234 JDB
 *   node src/vendor-batch-test.js brand-3004 8005199727 qwer1234 PP C202505280607593192
 *
 * 参数说明：
 *   - 租户：对应版面配置（brand-3004 等）
 *   - 账号：若为 12 位数字会自动拆分区号（如 918005199727 → 区号 91 + 手机号 8005199727）
 *   - 密码：登录密码
 *   - 厂商代码：如 JDB / PP / MINI，对应 vendorCode 参数
 *   - 分类code：可选，默认用已探查确认的 Slots 分类 C202505280607593192
 *
 * 固定：iPhone 17 Pro Max 尺寸、有头模式（config.js 默认 headless:false）、
 *      登录后直接跳转厂商游戏列表页，不处理首页及活动弹窗。
 *
 * 多账号并发（每个账号固定对应一个厂商）请用 src/vendor-batch-test-concurrent.js：
 *   node src/vendor-batch-test-concurrent.js <租户> <账号1>:<密码1>:<厂商1> <账号2>:<密码2>:<厂商2> ...
 *
 * 结果产出：
 *   - 失败截图：reports/vendor-batch/{vendor}/screenshots/{vendor}_{序号}.png
 *   - 汇总清单：reports/vendor-batch/{vendor}/{vendor}_result.json
 */
import { TestRunner } from './core/TestRunner.js';
import config, { dataConfig } from '../config.js';
import path from 'path';
import { fileURLToPath } from 'url';
import { normalizePhone } from './utils/account-loader.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const [brandArg, accountArg, passwordArg, vendorArg, categoryCodeArg] = process.argv.slice(2);

if (!brandArg || !accountArg || !passwordArg || !vendorArg) {
  console.error('\n❌ 参数不足。用法：');
  console.error('   node src/vendor-batch-test.js <租户> <账号> <密码> <厂商代码> [分类code]\n');
  process.exit(1);
}

const BRAND_NAME = brandArg;
console.log(`\n🏢 当前版面: ${BRAND_NAME}`);

let brandConfig = null;
try {
  const { ConfigLoader } = await import('../core/config-loader.js');
  const configLoader = new ConfigLoader(BRAND_NAME);
  await configLoader.load();
  brandConfig = configLoader;

  dataConfig.url = brandConfig.getBaseURL();
  const loginConfig = brandConfig.getLoginConfig();
  dataConfig.areaCodeData = loginConfig.area_code;

  console.log(`📍 版面地址: ${dataConfig.url}`);
} catch (error) {
  console.warn(`⚠️  无法加载版面配置: ${error.message}`);
  console.warn(`   将使用 config.js 中的默认配置`);
}

const { phone, areaCode } = normalizePhone(accountArg, dataConfig.areaCodeData);
dataConfig.userName = phone;
dataConfig.areaCodeData = areaCode;
dataConfig.password = passwordArg;
console.log(`👤 测试账号: 区号 ${areaCode} + ${phone}`);
console.log(`🎯 目标厂商: ${vendorArg}`);

process.env.VBT_VENDOR_CODE = vendorArg;
if (categoryCodeArg) process.env.VBT_CATEGORY_CODE = categoryCodeArg;

const testFiles = ['tests/vendor-batch-test.test.js'];
const testDevices = ['iphone17promax'];

config.debug = false;
config.report.screenshots = true;
config.screenshot.onError = true;

const absoluteTestFiles = testFiles.map(f => path.join(rootDir, f));
const runner = new TestRunner(config, rootDir);

console.log('\n🧪 三方游戏批量进入测试');
console.log('══════════════════════════════════════════');
console.log('🏢 测试版面: ' + BRAND_NAME);
console.log('🎯 厂商: ' + vendorArg);
console.log('📱 测试设备: ' + testDevices.join(', '));
console.log('══════════════════════════════════════════\n');

runner.run(absoluteTestFiles, { devices: testDevices }).then(results => {
  console.log('\n══════════════════════════════════════════');
  console.log('📊 测试结果');
  console.log('──────────────────────────────────────────');
  console.log('✅ 通过: ' + results.passed);
  console.log('❌ 失败: ' + results.failed);
  console.log('⏱️  耗时: ' + (results.duration / 1000).toFixed(2) + 's');
  console.log('══════════════════════════════════════════');

  if (results.reportPath) {
    console.log('\n📄 测试报告: ' + results.reportPath);
  }
  console.log(`📄 批量测试汇总清单: reports/vendor-batch/${vendorArg.toLowerCase()}/${vendorArg.toLowerCase()}_result.json`);
  console.log(`📸 失败截图目录: reports/vendor-batch/${vendorArg.toLowerCase()}/screenshots/\n`);

  process.exit(results.failed > 0 ? 1 : 0);
}).catch(err => {
  console.error('❌ 测试运行失败:', err);
  process.exit(1);
});
