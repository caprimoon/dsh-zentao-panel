// 开发用冒烟测试：不安装插件，以假 ctx 驱动 Host 半并直接调用各条路由。
// 用法：node scripts/smoke.mjs            读 + 写回 dry-run + 设置读写（写到临时目录，不动真实配置）
//      node scripts/smoke.mjs --comment   额外真提交一条备注并回读校验（会在禅道留痕）
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 凭证：优先环境变量，其次 scripts/.smoke.local.json（本机用，不入库）。
// 都没有时只验「未配置」这一条路径，其余在线用例跳过。
if (!process.env.ZENTAO_ACCOUNT) {
  const local = await readFile(join(import.meta.dirname, '.smoke.local.json'), 'utf8')
    .then((raw) => JSON.parse(raw))
    .catch(() => null)
  if (local !== null && typeof local.account === 'string') {
    process.env.ZENTAO_ACCOUNT = local.account
    process.env.ZENTAO_PASSWORD = String(local.password ?? '')
    if (typeof local.baseUrl === 'string') process.env.ZENTAO_BASE_URL = local.baseUrl
  }
}
const hasCredentials = typeof process.env.ZENTAO_ACCOUNT === 'string' && process.env.ZENTAO_ACCOUNT.length > 0

// 必须在 import 插件之前设：插件的设置文件路径在模块加载时就算好了
const sandbox = await mkdtemp(join(tmpdir(), 'ztp-settings-'))
process.env.DSH_PROFILE_DIR = sandbox

const { apply } = await import('../index.js')

const routes = []
const FAKE_WORKSPACES = [
  ['w1', 'E:\\dl-hope\\digital-factory-web', '森兰 CRM'],
  ['w2', 'E:\\dl-hope\\xhtd-factory-web', '鑫汇泰达'],
  ['w3', 'E:\\dl-hope\\dhzc-device-web', '东浩智创'],
  ['w4', 'E:\\dl-hope\\air-factory-web', '空调'],
]
const ctx = {
  effect(fn) {
    const dispose = fn()
    return () => {
      void dispose?.()
    }
  },
  get(name) {
    if (name === 'tools') {
      return {
        register(tool) {
          REGISTERED_TOOLS.push(tool)
          return () => {}
        },
      }
    }
    if (name === 'workspaceRegistry') {
      return {
        list: () =>
          FAKE_WORKSPACES.map(([id, path, title]) => ({ id, path, title, sessionIds: [] })),
      }
    }
    return undefined
  },
  connection: {
    fetch: {
      register(route) {
        routes.push(route)
        return async () => {}
      },
    },
  },
}

const REGISTERED_TOOLS = []
apply(ctx, {})

const route = (path) => {
  const found = routes.find((item) => item.path === path)
  if (found === undefined) throw new Error(`route not registered: ${path}`)
  return found
}

const getJson = async (path, url) => {
  const response = await route(path).fetch(new Request(`http://local${url}`))
  return { status: response.status, body: await response.json() }
}

const postJson = async (path, body) => {
  const response = await route(path).fetch(
    new Request(`http://local${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
  return { status: response.status, body: await response.json() }
}

/** 客户端契约：任何成功响应都必须带 ok: true（漏过这个标记导致写回被误判为失败过一次）。 */
const assertOk = (label, result) => {
  if (result.body.ok !== true) {
    console.log(`CONTRACT FAIL ${label}: missing ok:true ->`, JSON.stringify(result.body).slice(0, 160))
    process.exitCode = 1
  }
}

const started = Date.now()
const list = await getJson('/api/zentao-panel/worklist', '/api/zentao-panel/worklist?refresh=1')
console.log('worklist:', list.status, `${Date.now() - started}ms`)

if (!hasCredentials) {
  // 没配置账号时的行为：401 + 可识别 code，客户端据此直接弹「初始化」表单
  console.log('no credentials -> body:', JSON.stringify({ ok: list.body.ok, code: list.body.code, error: String(list.body.error).slice(0, 60) }))
  if (list.status !== 401 || list.body.code !== 'zentao-not-configured') {
    console.log('FAIL: 未配置时应返回 401 + code=zentao-not-configured')
    process.exitCode = 1
  }
  const settings = await getJson('/api/zentao-panel/settings', '/api/zentao-panel/settings')
  assertOk('settings GET (no credentials)', settings)
  console.log('settings still readable:', settings.status, '| password source:', settings.body.password.source)
  await rm(sandbox, { recursive: true, force: true })
  console.log('SKIP online cases (no credentials). 放一份 scripts/.smoke.local.json 或设 ZENTAO_ACCOUNT/ZENTAO_PASSWORD 可跑全量。')
  process.exit(process.exitCode ?? 0)
}

assertOk('worklist', list)
if (!list.body.ok) {
  console.log('ERROR:', list.body.error)
  await rm(sandbox, { recursive: true, force: true })
  process.exit(1)
}
const data = list.body
console.log('account:', data.account, '/', data.realname)
console.log('counts: tasks', data.tasks.length, 'bugs', data.bugs.length)
console.log('status:', data.status, 'stats:', data.stats)
// 回归守卫：0.10.0 用 `?pageID=` 翻页，禅道忽略该参数 → 只拿到第一页 20 条，
// 面板就永远少算。这里用 pager 的 recTotal 对比实际行数，取漏一条都算失败。
if (data.totals.expectedTasks !== data.tasks.length || data.totals.expectedBugs !== data.bugs.length) {
  console.log(
    `PAGING FAIL: pager 报 tasks=${data.totals.expectedTasks} bugs=${data.totals.expectedBugs}，实际取到 tasks=${data.tasks.length} bugs=${data.bugs.length}`,
  )
  process.exitCode = 1
} else {
  console.log('paging ok: pager recTotal 与实际条数一致（tasks', data.totals.expectedTasks, '/ bugs', data.totals.expectedBugs, '）')
}

/* ---------------- 设置 ---------------- */

const before = await getJson('/api/zentao-panel/settings', '/api/zentao-panel/settings')
assertOk('settings GET', before)
console.log('settings GET:', before.status, JSON.stringify({
  baseUrl: before.body.baseUrl,
  account: before.body.account,
  password: before.body.password,
  workspaces: before.body.workspaces?.length,
  effective: before.body.effective,
}))

const spaces = await getJson('/api/zentao-panel/workspaces', '/api/zentao-panel/workspaces')
assertOk('workspaces', spaces)
console.log('workspaces GET:', spaces.status, JSON.stringify(spaces.body.workspaces?.map((w) => `${w.folder}#${w.id}`)))

const saved = await postJson('/api/zentao-panel/settings', {
  baseUrl: 'http://192.168.7.253/zentao/',
  account: 'luozhihao',
  password: 'test-only',
  defaultWorkspace: 'digital-factory-web',
  workspaces: [
    { keywords: '森兰，森兰CRM', folder: 'digital-factory-web' },
    { keywords: ['空调'], folder: 'air-factory-web' },
  ],
})
console.log('settings POST:', saved.status, JSON.stringify({
  baseUrl: saved.body.baseUrl,
  account: saved.body.account,
  defaultWorkspace: saved.body.defaultWorkspace,
  password: saved.body.password,
  workspaces: saved.body.workspaces,
}))
console.log('settings file:', await readFile(join(sandbox, '.zentao-panel', 'settings.json'), 'utf8'))

const badUrl = await postJson('/api/zentao-panel/settings', { baseUrl: 'ftp://x' })
console.log('reject bad baseUrl:', badUrl.status, badUrl.body.error)
const badFolder = await postJson('/api/zentao-panel/settings', {
  workspaces: [{ keywords: ['x'], folder: '../etc' }],
})
console.log('reject path in folder:', badFolder.status, badFolder.body.error)
const badKeywords = await postJson('/api/zentao-panel/settings', { workspaces: [{ keywords: [], folder: 'a' }] })
console.log('reject empty keywords:', badKeywords.status, badKeywords.body.error)

const cleared = await postJson('/api/zentao-panel/settings', { clearPassword: true })
console.log('clear password:', cleared.status, JSON.stringify(cleared.body.password))

await rm(sandbox, { recursive: true, force: true })

/* ---------------- 详情与写回 ---------------- */

if (data.tasks.length === 0) {
  console.log('没有未完成任务，跳过详情与写回测试')
  process.exit(0)
}

const task = data.tasks[0]
const detail = await getJson('/api/zentao-panel/detail', `/api/zentao-panel/detail?type=task&id=${task.id}`)
console.log('task detail:', detail.status, JSON.stringify({ name: detail.body.name, status: detail.body.status, my: detail.body.my, team: detail.body.team?.length, actions: detail.body.actions?.length }))

const plan = await postJson('/api/zentao-panel/task-finish', { id: task.id, hours: 1, note: '插件 dry-run 校验', dryRun: true })
assertOk('finish dry-run', plan)
console.log('finish dry-run:', plan.status, JSON.stringify(plan.body.plan ?? plan.body.error))

const commentPlan = await postJson('/api/zentao-panel/comment', { type: 'task', id: task.id, text: '插件 dry-run 校验', dryRun: true })
assertOk('comment dry-run', commentPlan)
console.log('comment dry-run:', commentPlan.status, JSON.stringify(commentPlan.body.plan ?? commentPlan.body.error))

const bad = await postJson('/api/zentao-panel/comment', { type: 'task', id: task.id, text: '', dryRun: true })
console.log('comment empty rejected:', bad.status, bad.body.error)

/* ---------------- Bug 解决（只做 dry-run，绝不真解决） ---------------- */

// 挑一条「激活」状态的 Bug 做解决流程校验；已解决/已关闭的拿不到解决表单（会 409）
const bug = data.bugs.find((item) => item.status === 'active') ?? data.bugs[0]
if (bug !== undefined) {
  const form = await getJson('/api/zentao-panel/bug-resolve-form', `/api/zentao-panel/bug-resolve-form?id=${bug.id}`)
  assertOk('resolve form', form)
  console.log('resolve form:', form.status, JSON.stringify({
    id: form.body.id,
    status: form.body.status,
    resolutions: form.body.resolutions?.map((item) => `${item.value}=${item.text}`).slice(0, 8),
    builds: form.body.builds?.length,
    defaultResolution: form.body.defaultResolution,
    defaultBuild: form.body.defaultBuild,
  }))

  const resolvePlan = await postJson('/api/zentao-panel/bug-resolve', {
    id: bug.id,
    resolution: form.body.defaultResolution,
    resolvedBuild: form.body.defaultBuild,
    comment: '插件 dry-run 校验',
    dryRun: true,
  })
  assertOk('resolve dry-run', resolvePlan)
  console.log('resolve dry-run:', resolvePlan.status, JSON.stringify(resolvePlan.body.plan ?? resolvePlan.body.error))

  const badResolution = await postJson('/api/zentao-panel/bug-resolve', { id: bug.id, resolution: 'nonsense', dryRun: true })
  console.log('reject bad resolution:', badResolution.status, badResolution.body.error)

  const badDuplicate = await postJson('/api/zentao-panel/bug-resolve', { id: bug.id, resolution: 'duplicate', dryRun: true })
  console.log('reject duplicate without id:', badDuplicate.status, badDuplicate.body.error)

  const badBuild = await postJson('/api/zentao-panel/bug-resolve', {
    id: bug.id,
    resolution: form.body.defaultResolution,
    resolvedBuild: 'no-such-build',
    dryRun: true,
  })
  console.log('reject bad build:', badBuild.status, badBuild.body.error)
}

/* ---------------- agent 工具（与面板共用同一套代码） ---------------- */

console.log('tools registered:', REGISTERED_TOOLS.map((tool) => tool.name).join(', '))
const tool = (name) => REGISTERED_TOOLS.find((item) => item.name === name)
const render = (definition, args, value) => {
  const blocks = definition.output.render(args, value)
  return Array.isArray(blocks) ? blocks.map((block) => block.text || '').join('\n') : String(blocks)
}

const worklistTool = tool('zentao_worklist')
if (worklistTool !== undefined) {
  const value = await worklistTool.execute({}, {})
  const text = render(worklistTool, {}, value)
  console.log('--- zentao_worklist ---')
  console.log(text.split('\n').slice(0, 6).join('\n'))
  console.log('... lines:', text.split('\n').length)

  const detailTool = tool('zentao_detail')
  const detailValue = await detailTool.execute({ type: 'bug', id: bug.id ?? '1736' }, {})
  console.log('--- zentao_detail (bug) ---')
  console.log(render(detailTool, { type: 'bug' }, detailValue).split('\n').slice(0, 4).join('\n'))

  const resolveTool = tool('zentao_resolve_bug')
  const planValue = await resolveTool.execute({ id: bug.id, resolution: 'fixed' }, {})
  console.log('--- zentao_resolve_bug (dry-run via tool) ---')
  console.log(render(resolveTool, {}, planValue))

  try {
    await resolveTool.execute({ id: bug.id, resolution: 'nope' }, {})
    console.log('tool bad resolution: NOT REJECTED')
    process.exitCode = 1
  } catch (failure) {
    console.log('tool bad resolution rejected:', String(failure.message).slice(0, 160))
  }
}

if (process.argv.includes('--comment')) {
  // 默认用第二条任务，避免和上一次验证留在同一张单上
  const target = process.env.ZTP_ID ?? data.tasks[1]?.id ?? task.id
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ')
  const text = `插件写回验证 ${stamp}（可删除）`
  const real = await postJson('/api/zentao-panel/comment', { type: 'task', id: target, text })
  console.log('comment real:', real.status, JSON.stringify({ verified: real.body.verified, warning: real.body.warning, recent: real.body.recent }, null, 2))
  console.log(text)
}
