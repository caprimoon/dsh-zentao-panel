/**
 * 开工工作区映射的回归测试。
 *
 * 直接从 client.js 里抽真实实现来跑（不是复制件），所以改了实现这里就会跟着变；
 * 运行：node scripts/keyword.test.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'client.js'), 'utf8')
const start = source.indexOf('    function findByFolder(')
const end = source.indexOf('    /** 一键开工：把任务上下文写成一段可直接发送的请求。 */')
if (start < 0 || end < 0) {
  throw new Error('client.js 结构变了：找不到 findByFolder … buildPrompt 之间的映射实现')
}
const code = source.slice(start, end)
const mapping = new Function(
  'PROJECT_WORKSPACES',
  `${code}; return { keywordMatches, ruleMatches, reorderRows, resolveTarget, findByFolder }`,
)([])

let passed = 0
function check(label, actual, expected) {
  assert.deepEqual(actual, expected, label)
  passed += 1
}

const haystackOf = (row) =>
  [row.name, row.title, row.project, row.execution, row.product]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()

/* ---------------- 单个关键字 ---------------- */

check('普通包含命中', mapping.keywordMatches('东浩', '【东浩智创】大屏'), true)
check('普通包含未命中', mapping.keywordMatches('森兰', '【东浩智创】大屏'), false)
check('AND 两词都在 → 命中', mapping.keywordMatches('东浩+大屏', '【东浩智创】大屏，取消跳转'), true)
check('AND 缺一词 → 不命中', mapping.keywordMatches('东浩+大屏', '【东浩智创】报警规则配置'), false)
check('全角加号', mapping.keywordMatches('东浩＋大屏', '东浩 大屏'), true)
check('加号两侧空格', mapping.keywordMatches(' 东浩 + 大屏 ', '东浩 大屏'), true)
check('空关键字', mapping.keywordMatches('', '东浩'), false)
check('只有加号', mapping.keywordMatches('+', '东浩'), false)
check('大小写不敏感', mapping.keywordMatches('OEE', '去掉 oee 显示'), true)
check('c++ 按字面匹配', mapping.keywordMatches('c++', 'c++ 编译'), true)
check('c++ 不吃任意含 c 的标题', mapping.keywordMatches('c++', 'abc 大屏'), false)
check('1+1 按字面匹配', mapping.keywordMatches('1+1', 'v1 版本'), false)
check('数字关键字', mapping.keywordMatches(123, '任务 123'), true)

/* ---------------- 整行规则 ---------------- */

check('OR：任一关键字命中', mapping.ruleMatches({ keywords: ['鑫汇泰达', 'xhtd'] }, 'xhtd 报警推送'), true)
check('OR：大写标题也能命中', mapping.ruleMatches({ keywords: ['鑫汇泰达', 'xhtd'] }, haystackOf({ name: 'XHTD 报警推送' })), true)
check('空 keyword 行不命中', mapping.ruleMatches({ keywords: [] }, '东浩 大屏'), false)
check('缺 keywords 字段不炸', mapping.ruleMatches({}, '东浩 大屏'), false)
check('null 规则不炸', mapping.ruleMatches(null, '东浩 大屏'), false)

/* ---------------- 拖拽排序 ---------------- */

const rowsOf = (labels) => labels.map((label) => ({ keywords: [label], folder: `${label}-ws` }))
const labelsOf = (rows) => rows.map((row) => row.keywords[0])
check('下移一行', labelsOf(mapping.reorderRows(rowsOf(['a', 'b', 'c']), 0, 1)), ['b', 'a', 'c'])
check('上移一行', labelsOf(mapping.reorderRows(rowsOf(['a', 'b', 'c']), 2, 0)), ['c', 'a', 'b'])
check('拖到原位不变', mapping.reorderRows(rowsOf(['a', 'b']), 0, 0).map((row) => row.folder), ['a-ws', 'b-ws'])
check('越界不动', labelsOf(mapping.reorderRows(rowsOf(['a', 'b']), 0, 5)), ['a', 'b'])
check('负数不动', labelsOf(mapping.reorderRows(rowsOf(['a', 'b']), -1, 1)), ['a', 'b'])
check('原数组不被改写', (() => {
  const source = rowsOf(['a', 'b', 'c'])
  mapping.reorderRows(source, 2, 0)
  return labelsOf(source)
})(), ['a', 'b', 'c'])
check('空数组不炸', mapping.reorderRows([], 0, 1).length, 0)
check('非数组原样返回', mapping.reorderRows(null, 0, 1), null)

/* ---------------- 开工落点 ---------------- */

const spaces = [
  ['digital-factory-web', 'w-digital'],
  ['xhtd-factory-web', 'w-xhtd'],
  ['xn-factory-web', 'w-xn'],
  ['intl-factory-web', 'w-intl'],
  ['air-factory-web', 'w-air'],
  ['dhzc-bigscreen', 'w-bigscreen'],
  ['dhzc-device-web', 'w-device'],
].map(([folder, workspaceId]) => ({ workspaceId, folders: [folder] }))

const rules = [
  { keywords: ['东浩+大屏'], folder: 'dhzc-bigscreen' },
  { keywords: ['森兰'], folder: 'digital-factory-web' },
  { keywords: ['鑫汇泰达', 'xhtd'], folder: 'xhtd-factory-web' },
  { keywords: ['新能'], folder: 'xn-factory-web' },
  { keywords: ['国际'], folder: 'intl-factory-web' },
  { keywords: ['空调'], folder: 'air-factory-web' },
  { keywords: ['东浩', 'dhzc'], folder: 'dhzc-device-web' },
]
const resolve = (row) => mapping.resolveTarget(spaces, row, rules, '')

const bigscreen = {
  name: '【东浩智创】大屏，取消监测设备详情页的链接跳转',
  project: '数字化工厂',
}
check('东浩大屏任务 → dhzc-bigscreen', resolve(bigscreen), {
  status: 'matched',
  folder: 'dhzc-bigscreen',
  workspaceId: 'w-bigscreen',
  fallback: '',
})
check('普通东浩任务 → dhzc-device-web', resolve({ name: '【东浩智创】实时监控，去掉 OEE', project: '数字化工厂' }).folder, 'dhzc-device-web')
check('英文标题只写 dhzc → dhzc-device-web', resolve({ name: 'dhzc 巡检看板' }).folder, 'dhzc-device-web')
check('森兰 → digital-factory-web', resolve({ name: '【森兰】巡检' }).folder, 'digital-factory-web')
check('空调 → air-factory-web', resolve({ name: '空调 加个筛选' }).folder, 'air-factory-web')
check('没有任何关键字 → none', resolve({ name: '未知项目任务' }), {
  status: 'none',
  folder: '',
  workspaceId: null,
  fallback: '',
})

const missing = mapping.resolveTarget(spaces, { name: '【东浩智创】大屏' }, [{ keywords: ['东浩+大屏'], folder: 'no-such-ws' }], '')
check('命中但工作区不存在 → missing 且不再下试', missing, {
  status: 'missing',
  folder: 'no-such-ws',
  workspaceId: null,
  fallback: '',
})

const direct = mapping.resolveTarget(spaces, { name: '修复 dhzc-bigscreen 字体' }, [], '')
check('标题里写了目录名 → 直接命中', direct, {
  status: 'matched',
  folder: 'dhzc-bigscreen',
  workspaceId: 'w-bigscreen',
  fallback: '',
})

check('空标题不炸', resolve({}), { status: 'none', folder: '', workspaceId: null, fallback: '' })

/* ---------------- 真实配置文件 ---------------- */

const settingsFiles = [
  join(process.env.DSH_PROFILE_DIR ?? join(process.env.USERPROFILE ?? '', '.dsh'), '.zentao-panel', 'settings.json'),
  join(process.env.USERPROFILE ?? '', '.dsh', 'profiles', 'desktop', '.zentao-panel', 'settings.json'),
]
const settingsFile = settingsFiles.find((file) => file.length > 20 && existsSync(file))
if (settingsFile !== undefined) {
  const configured = JSON.parse(readFileSync(settingsFile, 'utf8')).workspaces
  const live = (row) => mapping.resolveTarget(spaces, row, configured, '').folder
  check(`${settingsFile}: 东浩大屏 → dhzc-bigscreen`, live(bigscreen), 'dhzc-bigscreen')
  check(`${settingsFile}: 普通东浩 → dhzc-device-web`, live({ name: '【东浩智创】用户管理，头像上传报错' }), 'dhzc-device-web')
  check(`${settingsFile}: 国际 → intl-factory-web`, live({ name: '国际 项目任务' }), 'intl-factory-web')
} else {
  console.log('skip: 没有找到 settings.json，跳过真实配置校验')
}

console.log(`ok: ${passed} 条断言通过`)
