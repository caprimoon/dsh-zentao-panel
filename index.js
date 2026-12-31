/**
 * 禅道面板 · Host 半。
 *
 * 取数路径（都是禅道页面自己的 .json 视图，字段最全）：
 *   1. GET  /user-refreshRandom.html  取登录随机数
 *   2. POST /user-login.html          表单登录（password = md5(md5(pwd) + rand)）
 *   3. GET  /my-work-<task|bug>-assignedTo-0-id_desc-<recTotal>-<recPerPage>-<pageID>.json
 *      列表 .json 视图，带 pager / todoCount / users。分页只认 path-info 段，
 *      `?pageID=2` 会被禅道忽略（永远回第 1 页），必须走路径参数。
 *   4. GET  /task-view-<id>.json、/bug-view-<id>.json   详情与动态
 *
 * 对外只暴露给 Web 面板的两条只读路由，不写任何禅道数据。
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const ROUTE_BASE = '/api/zentao-panel'
const DEFAULT_BASE_URL = 'http://localhost/zentao'
/** 插件自己的设置文件：口令外的配置都放这里（profile 目录下，删掉即恢复默认）。 */
const SETTINGS_FILE = join(
  process.env.DSH_PROFILE_DIR ?? join(homedir(), '.dsh'),
  '.zentao-panel',
  'settings.json',
)
/** 密码优先存宿主凭证服务，其次才落到设置文件。 */
const PASSWORD_REF = 'ZENTAO_PASSWORD'

/**
 * 开工会话的工作区映射默认表。
 * 刻意留空：项目名到工作区目录的对应关系属于各自团队的私事，请在面板「设置」里维护。
 * 格式：[{ keywords: ['关键字'], folder: '工作区文件夹名' }]
 */
const DEFAULT_WORKSPACES = []
const REQUEST_TIMEOUT_MS = 20_000
const WORKLIST_TTL_MS = 30_000
/** 一次把一页拉满，绝大多数账号一次请求就取全；超出时再按 pageID 翻页。 */
const PAGE_SIZE = 100
const MAX_PAGES = 50
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'

/** 未完成任务：未开始 / 进行中 / 已暂停。 */
const TASK_OPEN = new Set(['wait', 'doing', 'pause'])
/** 未关闭 Bug：激活 / 已解决未关闭。 */
const BUG_OPEN = new Set(['active', 'resolved'])

const ACTION_LABEL = {
  opened: '创建',
  created: '创建',
  edited: '编辑',
  finished: '完成',
  started: '开始',
  paused: '暂停',
  canceled: '取消',
  activated: '激活',
  assigned: '指派',
  commented: '备注',
  resolved: '解决',
  closed: '关闭',
  editfile: '更新附件',
  restarted: '重新开始',
  transferred: '多人转派',
  delayed: '延期',
  activated: '激活',
  imported: '导入',
  'import': '导入',
}

export const inject = ['connection']

export function apply(ctx, config = {}) {
  const options = normalizeOptions(config)
  /** @type {{ base: string, jar: Map<string, string>, account: string } | null} */
  let session = null
  /** @type {{ at: number, value: object } | null} */
  let cachedWorklist = null
  /** @type {Promise<object> | null} */
  let inflight = null

  // agent 工具与面板共用下面这些函数和同一份配置
  installTools(ctx, { worklist, readDetail, finishTask, addComment, resolveBug })

  ctx.effect(
    () => {
      const off = ctx.connection.fetch.register({
        path: `${ROUTE_BASE}/worklist`,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (request) => handle(request, () => worklist(new URL(request.url).searchParams.get('refresh') === '1')),
      })
      return () => {
        void Promise.resolve(off()).catch(() => {})
      }
    },
    'dsh-zentao-panel: worklist route',
  )

  ctx.effect(
    () => {
      const off = ctx.connection.fetch.register({
        path: `${ROUTE_BASE}/detail`,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (request) => {
          const params = new URL(request.url).searchParams
          return handle(request, () => readDetail(params.get('type') === 'bug' ? 'bug' : 'task', params.get('id')))
        },
      })
      return () => {
        void Promise.resolve(off()).catch(() => {})
      }
    },
    'dsh-zentao-panel: detail route',
  )

  ctx.effect(
    () => {
      const off = ctx.connection.fetch.register({
        path: `${ROUTE_BASE}/task-finish`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: (request) => handle(request, async () => finishTask(await readJsonBody(request))),
      })
      return () => {
        void Promise.resolve(off()).catch(() => {})
      }
    },
    'dsh-zentao-panel: finish route',
  )

  ctx.effect(
    () => {
      const off = ctx.connection.fetch.register({
        path: `${ROUTE_BASE}/comment`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: (request) => handle(request, async () => addComment(await readJsonBody(request))),
      })
      return () => {
        void Promise.resolve(off()).catch(() => {})
      }
    },
    'dsh-zentao-panel: comment route',
  )

  ctx.effect(
    () => {
      const off = ctx.connection.fetch.register({
        path: `${ROUTE_BASE}/bug-resolve-form`,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (request) =>
          handle(request, () => readResolveForm(new URL(request.url).searchParams.get('id'))),
      })
      return () => {
        void Promise.resolve(off()).catch(() => {})
      }
    },
    'dsh-zentao-panel: resolve form route',
  )

  ctx.effect(
    () => {
      const off = ctx.connection.fetch.register({
        path: `${ROUTE_BASE}/bug-resolve`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: (request) => handle(request, async () => resolveBug(await readJsonBody(request))),
      })
      return () => {
        void Promise.resolve(off()).catch(() => {})
      }
    },
    'dsh-zentao-panel: resolve route',
  )

  ctx.effect(
    () => {
      const off = ctx.connection.fetch.register({
        path: `${ROUTE_BASE}/settings`,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: (request) =>
          handle(request, async () =>
            request.method === 'POST' ? saveSettings(await readJsonBody(request)) : readSettingsForUi(),
          ),
      })
      return () => {
        void Promise.resolve(off()).catch(() => {})
      }
    },
    'dsh-zentao-panel: settings route',
  )

  ctx.effect(
    () => {
      const off = ctx.connection.fetch.register({
        path: `${ROUTE_BASE}/workspaces`,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (request) => handle(request, async () => listWorkspaces()),
      })
      return () => {
        void Promise.resolve(off()).catch(() => {})
      }
    },
    'dsh-zentao-panel: workspaces route',
  )

  async function handle(_request, run) {
    const request = _request
    const started = Date.now()
    try {
      const value = await run()
      // 只记写操作：GET 每 5~10 分钟就轮询一次，没必要一直写盘
      if (request.method !== 'GET') {
        await logLine(`OK  ${request.method} ${new URL(request.url).pathname} ${Date.now() - started}ms ${shortShape(value)}`)
      }
      // 成功响应统一带 ok: true —— 客户端以它作为契约，
      // 漏掉一次就会把正确结果当失败（写回接口就踩过这个坑）。
      return json(value !== null && typeof value === 'object' && !Array.isArray(value) ? { ...value, ok: true } : { ok: true, value })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const status = error !== null && typeof error === 'object' && 'status' in error ? Number(error.status) : 502
      const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : ''
      await logLine(`ERR ${request.method} ${new URL(request.url).pathname} ${Date.now() - started}ms ${status} ${message.slice(0, 200)}`)
      return json(
        code.length > 0 ? { ok: false, error: message, code } : { ok: false, error: message },
        Number.isFinite(status) ? status : 502,
      )
    }
  }

  async function worklist(refresh) {
    if (!refresh && cachedWorklist !== null && Date.now() - cachedWorklist.at < WORKLIST_TTL_MS) {
      return cachedWorklist.value
    }
    if (inflight !== null) return inflight
    inflight = (async () => {
      const settings = await resolveSettings()
      const value = await withSession(settings, async (client) => {
        const [taskPage, bugPage] = await Promise.all([
          collect(client, 'task', 'tasks'),
          collect(client, 'bug', 'bugs'),
        ])
        return compose(settings, taskPage, bugPage)
      })
      cachedWorklist = { at: Date.now(), value }
      return value
    })()
    try {
      return await inflight
    } finally {
      inflight = null
    }
  }

  async function readDetail(type, rawId) {
    const id = String(rawId ?? '').trim()
    if (!/^\d{1,9}$/.test(id)) {
      throw httpError(400, '缺少或非法的单号')
    }
    const settings = await resolveSettings()
    return withSession(settings, async (client) => {
      const path = type === 'bug' ? `/bug-view-${id}.json` : `/task-view-${id}.json`
      const page = await fetchJsonPage(client, path)
      if (page.expired) throw httpError(404, `读不到 ${type === 'bug' ? 'Bug' : '任务'} #${id}（可能不存在或无权限）`)
      return type === 'bug' ? composeBugDetail(settings, id, page.data) : composeTaskDetail(settings, id, page.data)
    })
  }

  /* ---------------------------- 写回 ---------------------------- */

  /** 读「解决 Bug」表单：真实选项 + uid（zui picker 里带着，别自己编）。 */
  async function readResolveForm(rawId) {
    const id = String(rawId ?? '').trim()
    if (!/^\d{1,9}$/.test(id)) throw httpError(400, '缺少或非法的 Bug 号')
    const settings = await resolveSettings()
    return withSession(settings, async (client) => {
      const view = await fetchJsonPage(client, `/bug-view-${id}.json`)
      if (view.expired) throw httpError(404, `读不到 Bug #${id}`)
      const bug = view.data.bug || {}
      const status = String(bug.status ?? '')
      if (status !== 'active') throw httpError(409, `Bug #${id} 当前状态是 ${status}，只有「激活」状态才能解决`)
      const page = await client.request(`/bug-resolve-${id}.html`)
      const html = page.text
      const uid = inputValue(html, 'uid') || ''
      if (uid.length === 0) throw httpError(409, `解决表单打不开（HTTP ${page.status}），可能没有解决权限`)
      const resolutions = parsePickerItems(html, 'resolution').filter((item) => item.value.length > 0)
      const builds = parsePickerItems(html, 'resolvedBuild')
        .filter((item) => item.value.length > 0)
        .slice(0, 60)
      return {
        id,
        title: String(bug.title ?? ''),
        status,
        resolutions,
        builds,
        defaultResolution: resolutions.some((item) => item.value === 'fixed') ? 'fixed' : (resolutions[0] || {}).value ?? '',
        defaultBuild: builds.some((item) => item.value === 'trunk') ? 'trunk' : (builds[0] || {}).value ?? '',
      }
    })
  }

  /** 解决 Bug：POST /bug-resolve-<id>.html，提交后按回读的 status + resolution 判定成功。 */
  async function resolveBug(input) {
    const id = String(input.id ?? '').trim()
    if (!/^\d{1,9}$/.test(id)) throw httpError(400, '缺少或非法的 Bug 号')
    const resolution = String(input.resolution ?? '').trim()
    if (resolution.length === 0) throw httpError(400, '要选一个解决方案')
    const comment = String(input.comment ?? '').slice(0, 2000)
    const settings = await resolveSettings()
    return withSession(settings, async (client) => {
      const view = await fetchJsonPage(client, `/bug-view-${id}.json`)
      if (view.expired) throw httpError(404, `读不到 Bug #${id}`)
      const bug = view.data.bug || {}
      const status = String(bug.status ?? '')
      if (status !== 'active') throw httpError(409, `Bug #${id} 当前状态是 ${status}，只有「激活」状态才能解决`)

      const page = await client.request(`/bug-resolve-${id}.html`)
      const html = page.text
      const uid = inputValue(html, 'uid') || ''
      if (uid.length === 0) throw httpError(409, `解决表单打不开（HTTP ${page.status}），可能没有解决权限`)

      const resolutions = parsePickerItems(html, 'resolution')
      const available = resolutions.filter((item) => item.value.length > 0)
      const chosen = resolutions.find((item) => item.value === resolution)
      if (chosen === undefined) {
        throw httpError(
          400,
          `「${resolution}」不是禅道允许的解决方案；可用值：${available.map((item) => `${item.value}=${item.text}`).join('、')}`,
        )
      }
      const builds = parsePickerItems(html, 'resolvedBuild').map((item) => item.value)
      const resolvedBuild = String(input.resolvedBuild ?? '').trim()
      if (resolvedBuild.length > 0 && !builds.includes(resolvedBuild)) {
        throw httpError(400, `解决版本「${resolvedBuild}」不在禅道的构建列表里`)
      }
      const duplicateBug = String(input.duplicateBug ?? '').trim()
      if (resolution === 'duplicate' && !/^\d{1,9}$/.test(duplicateBug)) {
        throw httpError(400, '选「重复」时必须填被重复的 Bug 号')
      }

      const plan = {
        action: '解决 Bug',
        id,
        title: String(bug.title ?? ''),
        from: status,
        to: 'resolved',
        resolution,
        resolutionText: chosen.text || resolution,
        availableResolutions: available.map((item) => `${item.value}=${item.text}`),
        resolvedBuild,
        duplicateBug: resolution === 'duplicate' ? duplicateBug : '',
        comment,
      }
      if (input.dryRun === true) return { dryRun: true, plan }

      const response = await client.request(`/bug-resolve-${id}.html`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        body: new URLSearchParams({
          resolution,
          resolvedBuild,
          duplicateBug: plan.duplicateBug,
          comment: toHtml(comment),
          uid,
          createBuild: '',
          buildName: '',
        }).toString(),
      })
      const reply = parseMaybeJson(response.text)
      if (reply !== null && reply.result && reply.result !== 'success') {
        throw httpError(502, `禅道拒绝：${reply.message || JSON.stringify(reply).slice(0, 200)}`)
      }

      const after = await fetchJsonPage(client, `/bug-view-${id}.json`)
      cachedWorklist = null
      if (after.expired) {
        return { dryRun: false, plan, verified: false, warning: '已提交，但读不回 Bug 详情，请到禅道确认' }
      }
      const bug2 = after.data.bug || {}
      const statusNow = String(bug2.status ?? '')
      const resolutionNow = String(bug2.resolution ?? '')
      const verified = statusNow === 'resolved' && resolutionNow === resolution
      return {
        dryRun: false,
        plan,
        verified,
        after: {
          status: statusNow,
          resolution: resolutionNow,
          resolvedBy: String(bug2.resolvedBy ?? ''),
          resolvedDate: String(bug2.resolvedDate ?? ''),
          assignedTo: String(bug2.assignedTo ?? ''),
        },
        ...(verified ? {} : { warning: '已提交，但回读的状态/解决方案与预期不符，请到禅道看一眼' }),
      }
    })
  }

  /** 完成任务：POST /task-finish-<id>.html，默认只返回计划；提交后以回读为准。 */
  async function finishTask(input) {
    const id = String(input.id ?? '').trim()
    if (!/^\d{1,9}$/.test(id)) throw httpError(400, '缺少或非法的任务号')
    const note = String(input.note ?? '').slice(0, 2000)
    const settings = await resolveSettings()
    const result = await withSession(settings, async (client) => {
      const view = await fetchJsonPage(client, `/task-view-${id}.json`)
      if (view.expired) throw httpError(404, `读不到任务 #${id}`)
      const task = view.data.task || {}
      if (['done', 'closed', 'canceled'].includes(String(task.status))) {
        throw httpError(409, `任务 #${id} 当前状态是 ${task.status}，不能再次完成`)
      }
      const beforeRow = myTeamRow(task, settings.account)
      if (beforeRow !== null && beforeRow.status === 'done') {
        throw httpError(409, `任务 #${id} 里你的分工已经是完成状态（已耗 ${num(beforeRow.consumed)}h），无需重复完成`)
      }

      const page = await client.request(`/task-finish-${id}.html`)
      const html = page.text
      if (!hasField(html, 'currentConsumed') || !hasField(html, 'uid')) {
        throw httpError(409, `完成任务表单打不开（HTTP ${page.status}）；可能状态已变或当前账号没有完成权限`)
      }
      const uid = inputValue(html, 'uid') || ''
      const assignedTo = inputValue(html, 'assignedTo') || ''
      const realStarted = inputValue(html, 'realStarted') || String(task.realStarted || '')
      const fallback = Number(inputValue(html, 'currentConsumed')) || 0
      const hours = input.hours === null || input.hours === undefined || input.hours === '' ? fallback : Number(input.hours)
      if (!Number.isFinite(hours) || hours < 0 || hours > 1000) throw httpError(400, '本次消耗工时必须在 0 ~ 1000 之间')

      const beforeConsumed = num(beforeRow === null ? task.consumed : beforeRow.consumed)
      const plan = {
        action: '完成任务',
        id,
        name: String(task.name ?? ''),
        mode: String(task.mode ?? ''),
        status: String(task.status ?? ''),
        hours,
        note,
        consumedBefore: beforeConsumed,
        consumedAfter: beforeConsumed + hours,
        multi: String(task.mode ?? '') === 'multi',
      }
      if (input.dryRun === true) return { dryRun: true, plan, url: `${settings.baseUrl}/task-finish-${id}.html` }

      const response = await client.request(`/task-finish-${id}.html`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        body: new URLSearchParams({
          currentConsumed: String(hours),
          assignedTo,
          realStarted,
          uid,
          comment: toHtml(note),
        }).toString(),
      })
      const reply = parseMaybeJson(response.text)
      if (reply !== null && reply.result && reply.result !== 'success') {
        throw httpError(502, `禅道拒绝：${reply.message || JSON.stringify(reply).slice(0, 200)}`)
      }

      // 禅道可能回 JSON，也可能回 parent.location.reload 的 HTML 壳，一律以回读为准
      const after = await fetchJsonPage(client, `/task-view-${id}.json`)
      if (after.expired) return { dryRun: false, plan, verified: false, reason: '提交后读不回任务详情，请到禅道页面确认', url: plan.url }
      const task2 = after.data.task || {}
      const afterRow = myTeamRow(task2, settings.account)
      const statusNow = afterRow === null ? String(task2.status ?? '') : String(afterRow.status ?? '')
      const consumedNow = num(afterRow === null ? task2.consumed : afterRow.consumed)
      const doneOk = afterRow === null ? ['done', 'closed'].includes(statusNow) : statusNow === 'done'
      const consumedOk = consumedNow >= beforeConsumed + hours - 0.001
      cachedWorklist = null
      return {
        dryRun: false,
        plan,
        verified: doneOk && consumedOk,
        doneOk,
        consumedOk,
        after: {
          status: String(task2.status ?? ''),
          myStatus: statusNow,
          myConsumed: consumedNow,
          consumed: num(task2.consumed),
          left: num(task2.left),
          finishedBy: String(task2.finishedBy ?? ''),
          finishedDate: String(task2.finishedDate ?? ''),
        },
        url: `${settings.baseUrl}/task-view-${id}.html`,
      }
    })
    return result.dryRun === false && result.verified !== true
      ? { ...result, warning: '已提交，但回读未确认；请到禅道页面看一眼' }
      : result
  }

  /** 加备注：POST /action-comment-<type>-<id>.html，提交后按动态里出现这段文字判定成功。 */
  async function addComment(input) {
    const type = input.type === 'bug' ? 'bug' : 'task'
    const id = String(input.id ?? '').trim()
    if (!/^\d{1,9}$/.test(id)) throw httpError(400, '缺少或非法的单号')
    const text = String(input.text ?? '').trim()
    if (text.length === 0) throw httpError(400, '备注内容不能为空')
    if (text.length > 2000) throw httpError(400, '备注不要超过 2000 字')
    const settings = await resolveSettings()
    return withSession(settings, async (client) => {
      const viewPath = `/${type}-view-${id}.json`
      const view = await fetchJsonPage(client, viewPath)
      if (view.expired) throw httpError(404, `读不到 ${type === 'bug' ? 'Bug' : '任务'} #${id}`)
      const beforeActions = new Set(
        Object.values((view.data && view.data.actions) || {}).map((action) => actionKey(action)),
      )
      const page = await client.request(`/action-comment-${type}-${id}.html`)
      const html = page.text
      const uid = inputValue(html, 'uid') || ''
      if (uid.length === 0 || !new RegExp(`action="/zentao/action-comment-${type}-${id}\\.html"`).test(html)) {
        throw httpError(409, `备注表单打不开（HTTP ${page.status}）；可能没有评论权限`)
      }
      const plan = { action: '加备注', type, id, text }
      if (input.dryRun === true) return { dryRun: true, plan, url: `${settings.baseUrl}/${type}-view-${id}.html` }

      const response = await client.request(`/action-comment-${type}-${id}.html`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        body: new URLSearchParams({ comment: toHtml(text), uid }).toString(),
      })
      const reply = parseMaybeJson(response.text)
      if (reply !== null && reply.result && reply.result !== 'success') {
        throw httpError(502, `禅道拒绝：${reply.message || JSON.stringify(reply).slice(0, 200)}`)
      }
      const after = await fetchJsonPage(client, viewPath)
      const actions = after.expired ? {} : after.data.actions || {}
      const needle = text.slice(0, 20)
      // 只认「提交之后新出现的」动态：历史里可能有一模一样的旧备注，
      // 直接扫全部动态会把一次失败的提交判成成功。
      const fresh = Object.values(actions).filter((action) => {
        if (action === null || typeof action !== 'object') return false
        return !beforeActions.has(actionKey(action))
      })
      const hit = fresh.some((action) => stripTags(action.comment).includes(needle))
      cachedWorklist = null
      return {
        dryRun: false,
        plan,
        verified: hit,
        recent: recentActions(actions, 3),
        url: `${settings.baseUrl}/${type}-view-${id}.html`,
        ...(hit ? {} : { warning: '已提交，但回读的新动态里没找到这段文字；请到禅道页面确认' }),
      }
    })
  }

  /** 用一次登录会话跑取数；会话失效时重登一次再试。 */
  async function withSession(settings, run) {
    let client = await ensureSession(settings, false)
    try {
      return await run(client)
    } catch (error) {
      if (error === null || typeof error !== 'object' || !('expired' in error)) throw error
      client = await ensureSession(settings, true)
      return run(client)
    }
  }

  async function ensureSession(settings, force) {
    if (!force && session !== null && session.base === settings.baseUrl && session.account === settings.account) {
      return session
    }
    if (settings.account.length === 0 || settings.password.length === 0) {
      throw httpError(
        401,
        '禅道账号未配置：打开侧栏「禅道」→「设置」页填写地址、账号与密码（密码存系统凭证），或设置环境变量 ZENTAO_ACCOUNT / ZENTAO_PASSWORD。',
        'zentao-not-configured',
      )
    }
    session = await login(settings)
    return session
  }

  /* ---------------------------- 设置 ---------------------------- */

  /**
   * 真正的工作区清单：来自宿主的工作区注册表。
   * 之前靠「会话反推工作区」是错的 —— 没开过会话的工作区根本看不到，
   * 于是映射命中后找不到目标，就会掉到别的规则上去。
   */
  async function listWorkspaces() {
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined) return { ok: true, workspaces: [], available: false }
    const rows = registry
      .list()
      .map((workspace) => {
        const path = String(workspace.path ?? '')
        const folder = path.split(/[\\/]/).filter(Boolean).pop() ?? ''
        return {
          id: String(workspace.id),
          folder,
          path,
          title: String(workspace.title ?? ''),
          sessions: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.length : 0,
        }
      })
      .filter((row) => row.folder.length > 0)
    return { ok: true, available: true, workspaces: rows }
  }

  function credentialsService() {
    const credentials = ctx.get('credentials')
    return credentials === undefined ? null : credentials
  }

  /** 密码优先从宿主凭证服务取；取不到再回落到设置文件。 */
  async function storedPassword() {
    const credentials = credentialsService()
    if (credentials === null) return null
    try {
      const resolved = await credentials.resolve(PASSWORD_REF)
      if (resolved !== undefined && resolved !== null && typeof resolved.value === 'string' && resolved.value.length > 0) {
        return { value: resolved.value, source: 'credentials' }
      }
    } catch {
      /* 凭证服务不可用就回落 */
    }
    return null
  }

  async function readOwnSettings() {
    const raw = await safeReadJson(SETTINGS_FILE)
    const source = raw !== null && typeof raw === 'object' ? raw : {}
    return {
      baseUrl: typeof source.baseUrl === 'string' ? source.baseUrl : '',
      account: typeof source.account === 'string' ? source.account : '',
      password: typeof source.password === 'string' ? source.password : '',
      defaultWorkspace: typeof source.defaultWorkspace === 'string' ? source.defaultWorkspace : '',
      workspaces: normalizeWorkspaces(source.workspaces),
    }
  }

  async function resolveSettings() {
    const own = await readOwnSettings()

    let password = ''
    let passwordSource = 'none'
    if (options.password) {
      password = options.password
      passwordSource = 'plugin config'
    }
    if (password.length === 0) {
      const stored = await storedPassword()
      if (stored !== null) {
        password = stored.value
        passwordSource = stored.source
      }
    }
    if (password.length === 0 && own.password.length > 0) {
      password = own.password
      passwordSource = 'settings file'
    }
    if (password.length === 0 && process.env.ZENTAO_PASSWORD) {
      password = String(process.env.ZENTAO_PASSWORD)
      passwordSource = 'environment'
    }

    return {
      baseUrl: trimSlash(options.baseUrl || own.baseUrl || process.env.ZENTAO_BASE_URL || DEFAULT_BASE_URL),
      account: String(options.account || own.account || process.env.ZENTAO_ACCOUNT || ''),
      password,
      passwordSource,
      realname: String(options.realname || ''),
      defaultWorkspace: own.defaultWorkspace,
      workspaces: own.workspaces ?? DEFAULT_WORKSPACES,
    }
  }

  /** 「设置」页要的数据：不返回密码本身，只返回是否已存 / 掩码 / 来源。 */
  async function readSettingsForUi() {
    const own = await readOwnSettings()
    const effective = await resolveSettings()
    let masked = null
    let storedInCredentials = false
    const credentials = credentialsService()
    if (credentials !== null) {
      try {
        const info = await credentials.describe(PASSWORD_REF)
        if (info !== undefined && info !== null) {
          storedInCredentials = info.configured === true
          masked = typeof info.masked === 'string' ? info.masked : null
        }
      } catch {
        /* ignore */
      }
    }
    return {
      ok: true,
      baseUrl: own.baseUrl,
      account: own.account,
      defaultWorkspace: own.defaultWorkspace,
      workspaces: own.workspaces ?? DEFAULT_WORKSPACES,
      defaults: { baseUrl: DEFAULT_BASE_URL, workspaces: DEFAULT_WORKSPACES, defaultWorkspace: '' },
      file: SETTINGS_FILE,
      password: {
        inCredentials: storedInCredentials,
        inSettingsFile: own.password.length > 0,
        masked,
        source: effective.passwordSource,
      },
      effective: {
        baseUrl: effective.baseUrl,
        account: effective.account,
        realname: effective.realname,
      },
    }
  }

  async function saveSettings(input) {
    const current = await readOwnSettings()
    let baseUrl = current.baseUrl
    let account = current.account

    if (input.baseUrl !== undefined) {
      const candidate = trimSlash(String(input.baseUrl).trim())
      if (!/^https?:\/\/[^\s]+$/i.test(candidate)) throw httpError(400, '禅道地址要以 http:// 或 https:// 开头')
      baseUrl = candidate
    }
    if (input.account !== undefined) {
      const candidate = String(input.account).trim()
      if (!/^[A-Za-z0-9._@-]{1,64}$/.test(candidate)) throw httpError(400, '账号只能包含字母、数字和 . _ @ -')
      account = candidate
    }
    const workspaces =
      input.workspaces === undefined ? (current.workspaces ?? DEFAULT_WORKSPACES) : validateWorkspaces(input.workspaces)

    let defaultWorkspace = current.defaultWorkspace ?? ''
    if (input.defaultWorkspace !== undefined) {
      const candidate = String(input.defaultWorkspace).trim()
      if (candidate.length > 120) throw httpError(400, '默认工作区名过长')
      if (/[\\/]/.test(candidate) || candidate.includes('..')) {
        throw httpError(400, '默认工作区只填文件夹名，不填路径')
      }
      defaultWorkspace = candidate
    }

    let password = current.password
    if (input.clearPassword === true) {
      const credentials = credentialsService()
      if (credentials !== null) {
        try {
          await credentials.unset(PASSWORD_REF)
        } catch {
          /* ignore */
        }
      }
      password = ''
    } else if (typeof input.password === 'string' && input.password.length > 0) {
      if (input.password.length > 200) throw httpError(400, '密码过长')
      const credentials = credentialsService()
      let stored = false
      if (credentials !== null) {
        try {
          await credentials.set(PASSWORD_REF, input.password)
          stored = true
        } catch {
          stored = false
        }
      }
      // 存进凭证服务就不在文件里留明文
      password = stored ? '' : input.password
    }

    await mkdir(dirname(SETTINGS_FILE), { recursive: true })
    await writeFile(
      SETTINGS_FILE,
      JSON.stringify({ baseUrl, account, password, defaultWorkspace, workspaces }, null, 2),
      'utf8',
    )

    // 换了地址或账号，旧会话和缓存全部作废
    session = null
    cachedWorklist = null
    return readSettingsForUi()
  }
}

/* ------------------------------- 取数 ------------------------------- */

/** 诊断日志：只留最近 64KB，用来确认「请求到底有没有进到插件里」。 */
const LOG_FILE = join(dirname(SETTINGS_FILE), 'requests.log')

async function logLine(line) {
  try {
    const previous = await readFile(LOG_FILE, 'utf8').catch(() => '')
    const stamp = new Date().toISOString().slice(11, 23)
    await mkdir(dirname(LOG_FILE), { recursive: true })
    await writeFile(LOG_FILE, `${previous}${stamp} ${line}\n`.slice(-65536), 'utf8')
  } catch {
    /* 日志失败不影响业务 */
  }
}

function shortShape(value) {
  if (value === null || typeof value !== 'object') return `body=${typeof value}`
  const keys = Object.keys(value)
  const size = (() => {
    try {
      return JSON.stringify(value).length
    } catch {
      return -1
    }
  })()
  return `keys=${keys.join(',')} bytes=${size}`
}

/** 读文件里的映射；没有有效条目时返回 null，让调用方回落到默认表。 */
function normalizeWorkspaces(value) {
  if (!Array.isArray(value)) return null
  const rows = value
    .filter((row) => row !== null && typeof row === 'object' && typeof row.folder === 'string')
    .map((row) => ({
      keywords: Array.isArray(row.keywords) ? row.keywords.map((k) => String(k).trim()).filter((k) => k.length > 0) : [],
      folder: String(row.folder).trim(),
    }))
    .filter((row) => row.keywords.length > 0 && row.folder.length > 0)
  return rows.length > 0 ? rows : null
}

/** 设置页提交上来的映射：宽松接受「关键字数组」或「逗号分隔字符串」。 */
function validateWorkspaces(value) {
  if (!Array.isArray(value)) throw httpError(400, '工作区映射必须是数组')
  if (value.length > 40) throw httpError(400, '映射条目过多（最多 40 条）')
  return value.map((row, index) => {
    const position = index + 1
    if (row === null || typeof row !== 'object') throw httpError(400, `第 ${position} 条映射格式不对`)
    const keywords = Array.isArray(row.keywords)
      ? row.keywords
      : String(row.keywords ?? '').split(/[,，]/)
    const cleaned = keywords.map((keyword) => String(keyword).trim()).filter((keyword) => keyword.length > 0)
    const folder = String(row.folder ?? '').trim()
    if (cleaned.length === 0) throw httpError(400, `第 ${position} 条映射没有填关键字`)
    if (cleaned.length > 6) throw httpError(400, `第 ${position} 条映射关键字最多 6 个`)
    if (folder.length === 0 || folder.length > 120) throw httpError(400, `第 ${position} 条映射的工作区名不合法`)
    if (/[\\/]/.test(folder) || folder.includes('..')) throw httpError(400, `第 ${position} 条映射只填文件夹名，不填路径`)
    return { keywords: cleaned.map((keyword) => keyword.slice(0, 30)), folder }
  })
}

/* ---------------------------- Agent 工具 ---------------------------- */

const textBlock = (text) => [{ type: 'text', text }]
const oneLine = (value) => String(value ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim()

const TASK_LABELS = { wait: '未开始', doing: '进行中', pause: '已暂停', done: '已完成', closed: '已关闭', canceled: '已取消' }
const BUG_LABELS = { active: '激活', resolved: '已解决', closed: '已关闭' }

function statusText(type, status) {
  const table = type === 'bug' ? BUG_LABELS : TASK_LABELS
  return table[String(status ?? '')] ?? (status || '—')
}

function formatClock(iso) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return String(iso ?? '')
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatWorklist(data) {
  const tasks = data.status.tasks
  const bugs = data.status.bugs
  const lines = [
    `禅道待办（${data.account}${data.realname && data.realname !== data.account ? ` / ${data.realname}` : ''}，取数于 ${formatClock(data.fetchedAt)}）`,
    `任务 ${data.tasks.length}（未开始 ${tasks.wait} / 进行中 ${tasks.doing} / 已暂停 ${tasks.pause}）· Bug ${data.bugs.length}（激活 ${bugs.active}${bugs.resolved ? ` / 已解决未关闭 ${bugs.resolved}` : ''}）· 剩余 ${data.stats.left}h（预计 ${data.stats.estimate}h）· 逾期 ${data.stats.overdue}${data.stats.dueToday ? ` · 今天到期 ${data.stats.dueToday}` : ''}`,
  ]
  if (data.tasks.length > 0) {
    lines.push('', '| ID | 任务 | 状态 | 优先级 | 项目 / 执行 | 剩余 | 截止 |', '| --- | --- | --- | --- | --- | --- | --- |')
    for (const row of data.tasks) {
      lines.push(
        `| ${row.id} | ${oneLine(row.name)} | ${statusText('task', row.status)} | P${row.pri || '—'} | ${oneLine([row.project, row.execution].filter(Boolean).join(' / ') || '—')} | ${row.left}h | ${row.deadline || '—'}${row.overdue ? '（逾期）' : ''} |`,
      )
    }
  }
  if (data.bugs.length > 0) {
    lines.push('', '| ID | Bug | 状态 | 严重度 | 产品 | 指派 | 截止 |', '| --- | --- | --- | --- | --- | --- | --- |')
    for (const row of data.bugs) {
      lines.push(
        `| ${row.id} | ${oneLine(row.title)} | ${statusText('bug', row.status)} | S${row.severity || '—'} | ${oneLine(row.product || '—')} | ${oneLine(row.assignee || '—')} | ${row.deadline || '—'}${row.overdue ? '（逾期）' : ''} |`,
      )
    }
  }
  if (data.tasks.length === 0 && data.bugs.length === 0) lines.push('', '当前没有未完成任务，也没有未关闭 Bug。')
  return lines.join('\n')
}

function formatDetail(type, detail) {
  const lines = []
  if (type === 'bug') {
    lines.push(`Bug #${detail.id} ${detail.title}`)
    lines.push(
      `状态 ${statusText('bug', detail.status)} · 严重度 S${detail.severity || '—'} · 优先级 P${detail.pri || '—'} · 产品 ${detail.product || '—'}${
        detail.bugType ? ` · 类型 ${detail.bugType}` : ''
      }`,
    )
    lines.push(`创建 ${detail.openedBy || '—'} ${detail.openedDate || ''} · 指派 ${detail.assignee || '—'} · 截止 ${detail.deadline || '—'}`)
  } else {
    lines.push(`任务 #${detail.id} ${detail.name}`)
    lines.push(
      `状态 ${statusText('task', detail.status)} · 优先级 P${detail.pri || '—'} · 项目 ${[detail.project, detail.execution].filter(Boolean).join(' / ') || '—'} · 指派 ${detail.assignee || '—'}`,
    )
    lines.push(
      `工时：合计 预计 ${detail.estimate}h / 已耗 ${detail.consumed}h / 剩余 ${detail.left}h${
        detail.my ? ` · 我的 已耗 ${detail.my.consumed}h / 剩余 ${detail.my.left}h（${statusText('task', detail.my.status)}）` : ''
      }`,
    )
    if (Array.isArray(detail.team) && detail.team.length > 1) {
      lines.push(
        `多人分工：${detail.team
          .map((member) => `${member.name || '?'} 预计${member.estimate}h / 已耗${member.consumed}h / 剩余${member.left}h / ${statusText('task', member.status)}${member.mine ? '（我）' : ''}`)
          .join('；')}`,
      )
    }
  }
  if (detail.description) lines.push('', '描述：', detail.description.slice(0, 1500))
  if (Array.isArray(detail.files) && detail.files.length > 0) {
    lines.push('', `附件：${detail.files.map((file) => `${file.name}${file.size > 0 ? `（${Math.round(file.size / 1024)}KB）` : ''}`).join('、')}`)
  }
  if (Array.isArray(detail.actions) && detail.actions.length > 0) {
    lines.push('', '最近动态：')
    for (const action of detail.actions.slice(0, 6)) {
      lines.push(`- ${action.date} ${action.actor} ${action.label}${action.comment ? `：${action.comment.slice(0, 160)}` : ''}`)
    }
  }
  lines.push('', `链接：${detail.url}`)
  return lines.join('\n')
}

function formatWriteResult(kind, value) {
  const plan = value.plan || {}
  const lines = []
  if (value.dryRun === true) {
    lines.push(`【计划，尚未写入禅道】${kind}`)
  } else {
    lines.push(`【已提交并回读】${kind}`)
  }
  const head = `#${plan.id ?? '?'} ${plan.name || plan.title || ''}`.trim()
  lines.push(head)
  if (kind === '完成任务') {
    lines.push(`本次消耗 ${plan.hours}h：已耗 ${plan.consumedBefore}h → ${plan.consumedAfter}h${plan.multi ? '（多人任务，只结束你这一份）' : ''}`)
  }
  if (kind === '解决 Bug') {
    lines.push(
      `状态 ${statusText('bug', plan.from)} → 已解决（${plan.resolutionText || plan.resolution}）${plan.resolvedBuild ? `，解决版本 ${plan.resolvedBuild}` : ''}${
        plan.duplicateBug ? `，重复 ${plan.duplicateBug}` : ''
      }`,
    )
    if (value.dryRun === true && Array.isArray(plan.availableResolutions)) {
      lines.push(`可用解决方案：${plan.availableResolutions.join('、')}`)
    }
  }
  const note = plan.comment || plan.text || plan.note
  if (note) lines.push(`备注：${note}`)
  if (value.dryRun === true) {
    lines.push('', '确认执行请再次调用同一工具，并传 confirm: true。')
    return lines.join('\n')
  }
  if (value.after && kind === '解决 Bug') {
    lines.push(`回读：状态 ${statusText('bug', value.after.status)} / 解决方案 ${value.after.resolution || '—'}${value.after.resolvedDate ? ` / ${value.after.resolvedDate}` : ''}`)
  }
  if (value.after && kind === '完成任务') {
    lines.push(`回读：我这份 ${statusText('task', value.after.myStatus)} / 已耗 ${value.after.myConsumed}h / 任务状态 ${statusText('task', value.after.status)}`)
  }
  lines.push(value.verified === true ? '回读校验：通过' : `回读校验：未通过${value.warning ? `（${value.warning}）` : ''}`)
  return lines.join('\n')
}

/**
 * 把插件的数据能力暴露成 agent 工具：与面板共用同一套取数/写回代码和同一份配置，
 * 因此不需要技能、不需要浏览器，也不需要文件里写死账号密码。
 */
function installTools(ctx, api) {
  const tools = ctx.get('tools')
  if (tools === undefined) return
  const passThrough = { type: 'object', additionalProperties: true }
  const definitions = [
    {
      name: 'zentao_worklist',
      description:
        '查询我本人在禅道（ZenTao）的未完成任务与未关闭 Bug，含状态、优先级、项目/执行、剩余工时、截止与逾期。触发词：禅道、禅道任务、我的任务、我的 Bug、未完成任务、未关闭 Bug、禅道待办。写操作请用 zentao_finish_task / zentao_comment / zentao_resolve_bug。',
      parameters: {
        type: 'object',
        properties: { refresh: { type: 'boolean', description: 'true 时跳过 30 秒缓存，强制重新取数' } },
        additionalProperties: false,
      },
      output: { schema: passThrough, render: (_args, value) => textBlock(formatWorklist(value)) },
      execute: async (args) => api.worklist(args !== null && typeof args === 'object' && args.refresh === true),
    },
    {
      name: 'zentao_detail',
      description:
        '查看禅道单条任务的详情（描述、工时、多人分工、最近动态）或单条 Bug 的详情（复现步骤、创建人、最近动态）。',
      parameters: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['task', 'bug'], description: 'task=任务，bug=Bug' },
          id: { type: 'string', description: '禅道单号，例如 2542' },
        },
        required: ['type', 'id'],
        additionalProperties: false,
      },
      output: {
        schema: passThrough,
        // 只认返回值里的 type：render 不依赖调用参数，避免参数缺失时把 Bug 当任务渲染
        render: (_args, value) => textBlock(formatDetail(value && value.type === 'bug' ? 'bug' : 'task', value)),
      },
      execute: async (args) => api.readDetail(args && args.type === 'bug' ? 'bug' : 'task', args && args.id),
    },
    {
      name: 'zentao_finish_task',
      description:
        '完成一条禅道任务（多人任务只结束你这一份），可带本次消耗工时与备注。默认只返回计划，不会写入；必须传 confirm: true 才真正提交，提交后按回读校验结果。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '任务号，例如 2542' },
          hours: { type: 'number', description: '本次消耗工时，例如 2' },
          note: { type: 'string', description: '写进完成记录的备注（可选）' },
          confirm: { type: 'boolean', description: 'true 才真正提交；省略或 false 仅预览' },
        },
        required: ['id', 'hours'],
        additionalProperties: false,
      },
      output: { schema: passThrough, render: (_args, value) => textBlock(formatWriteResult('完成任务', value)) },
      execute: async (args) =>
        api.finishTask({
          id: args && args.id,
          hours: args && args.hours,
          note: (args && args.note) || '',
          dryRun: !(args && args.confirm === true),
        }),
    },
    {
      name: 'zentao_comment',
      description:
        '给禅道任务或 Bug 加一条备注。默认只返回计划，不会写入；必须传 confirm: true 才真正提交，提交后按回读校验结果。',
      parameters: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['task', 'bug'], description: 'task=任务，bug=Bug' },
          id: { type: 'string', description: '单号，例如 1736' },
          text: { type: 'string', description: '备注内容' },
          confirm: { type: 'boolean', description: 'true 才真正提交；省略或 false 仅预览' },
        },
        required: ['type', 'id', 'text'],
        additionalProperties: false,
      },
      output: { schema: passThrough, render: (_args, value) => textBlock(formatWriteResult('加备注', value)) },
      execute: async (args) =>
        api.addComment({
          type: args && args.type === 'bug' ? 'bug' : 'task',
          id: args && args.id,
          text: args && args.text,
          dryRun: !(args && args.confirm === true),
        }),
    },
    {
      name: 'zentao_resolve_bug',
      description:
        '把禅道 Bug 解决（激活 → 已解决），可选解决版本、重复的 Bug 号与备注。默认只返回计划与可用解决方案，不会写入；必须传 confirm: true 才真正提交，提交后按回读的 status/resolution 校验。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Bug 号，例如 1736' },
          resolution: {
            type: 'string',
            description: '解决方案，例如 fixed（已解决）、bydesign、duplicate、notrepro、postponed、willnotfix、external。可用值以首次调用返回的提示为准。',
          },
          resolvedBuild: { type: 'string', description: '解决版本（可选），例如 trunk' },
          duplicateBug: { type: 'string', description: 'resolution=duplicate 时必填，被重复的 Bug 号' },
          comment: { type: 'string', description: '解决说明（可选）' },
          confirm: { type: 'boolean', description: 'true 才真正提交；省略或 false 仅预览' },
        },
        required: ['id', 'resolution'],
        additionalProperties: false,
      },
      output: { schema: passThrough, render: (_args, value) => textBlock(formatWriteResult('解决 Bug', value)) },
      execute: async (args) =>
        api.resolveBug({
          id: args && args.id,
          resolution: args && args.resolution,
          resolvedBuild: (args && args.resolvedBuild) || '',
          duplicateBug: (args && args.duplicateBug) || '',
          comment: (args && args.comment) || '',
          dryRun: !(args && args.confirm === true),
        }),
    },
  ]
  for (const tool of definitions) {
    ctx.effect(() => tools.register(tool), `dsh-zentao-panel: tool ${tool.name}`)
  }
}

function normalizeOptions(config) {
  const read = (key) => {
    const value = config !== null && typeof config === 'object' ? config[key] : undefined
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : ''
  }
  return {
    baseUrl: read('baseUrl'),
    account: read('account'),
    password: read('password'),
    realname: read('realname'),
  }
}

async function safeReadJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
}

function trimSlash(url) {
  return String(url).replace(/\/+$/, '')
}

function md5(text) {
  return createHash('md5').update(text, 'utf8').digest('hex')
}

function httpError(status, message, code) {
  const error = new Error(message)
  error.status = status
  if (typeof code === 'string' && code.length > 0) error.code = code
  return error
}

async function readJsonBody(request) {
  try {
    const body = await request.json()
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw httpError(400, '请求体必须是 JSON 对象')
    }
    return body
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'status' in error) throw error
    throw httpError(400, '请求体不是合法 JSON')
  }
}

function parseMaybeJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function escapeHtml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** 纯文本 -> 禅道编辑器 HTML（与技能里的 toHtml 一致）。 */
function toHtml(text) {
  if (text === null || text === undefined || String(text).length === 0) return ''
  return String(text)
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join('')
}

/** 从表单 HTML 里取某个 input 的 value。 */
function inputValue(html, name) {
  const tag = (String(html).match(new RegExp(`<input[^>]*name="${name}"[^>]*>`, 'i')) || [])[0]
  if (!tag) return null
  const value = tag.match(/value="([^"]*)"/i)
  return value ? value[1] : ''
}

function decodeEntities(text) {
  return String(text)
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/**
 * 禅道 20.x 的表单字段是 zui picker 渲染的，原生 <select> 里没有选项，
 * 但选项 JSON 完整地嵌在 `zui-create-picker="{...}"` 属性里，直接解析它。
 */
function parsePickerItems(html, name) {
  const source = String(html)
  const marker = `name&quot;:&quot;${name}&quot;`
  const at = source.indexOf(marker)
  if (at < 0) return []
  const start = source.lastIndexOf('zui-create-picker="', at)
  if (start < 0) return []
  const from = start + 'zui-create-picker="'.length
  const end = source.indexOf('"', from)
  if (end < 0) return []
  let parsed
  try {
    parsed = JSON.parse(decodeEntities(source.slice(from, end)))
  } catch {
    return []
  }
  return Array.isArray(parsed.items) && typeof parsed.items[0] === 'object'
    ? parsed.items
        .filter((item) => item !== null && typeof item === 'object')
        .map((item) => ({ value: String(item.value ?? ''), text: String(item.text ?? '').trim() }))
    : []
}

function hasField(html, name) {
  return new RegExp(`name="${name}"`, 'i').test(String(html))
}

/** 多人任务里找「我」这一份分工。 */
function myTeamRow(task, account) {
  const team = task !== null && typeof task === 'object' && task.team !== null && typeof task.team === 'object' ? task.team : {}
  const rows = Array.isArray(team) ? team : Object.values(team)
  return rows.find((member) => member !== null && typeof member === 'object' && member.account === account) || null
}

function expiredError() {
  const error = new Error('禅道会话已失效')
  error.expired = true
  return error
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

class ZenTaoClient {
  constructor(baseUrl) {
    this.base = trimSlash(baseUrl)
    this.jar = new Map()
    this.account = ''
  }

  cookieHeader() {
    return [...this.jar.entries()].map(([key, value]) => `${key}=${value}`).join('; ')
  }

  absorb(response) {
    const list =
      typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie()
        : [response.headers.get('set-cookie')].filter(Boolean)
    for (const raw of list) {
      const parts = String(raw).split(';')
      const pair = parts[0]
      const index = pair.indexOf('=')
      if (index < 0) continue
      const key = pair.slice(0, index).trim()
      const value = pair.slice(index + 1).trim()
      if (key.length === 0) continue
      const attrs = parts.slice(1).join(';').toLowerCase()
      if (value.length === 0 || value === 'deleted' || /max-age\s*=\s*0\b/.test(attrs)) {
        this.jar.delete(key)
        continue
      }
      this.jar.set(key, value)
    }
  }

  async request(pathname, { method = 'GET', headers = {}, body } = {}) {
    const url = this.base + pathname
    let response
    try {
      response = await fetch(url, {
        method,
        headers: {
          'X-Requested-With': 'XMLHttpRequest',
          'User-Agent': USER_AGENT,
          Referer: `${this.base}/`,
          ...(this.jar.size > 0 ? { Cookie: this.cookieHeader() } : {}),
          ...headers,
        },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (error) {
      throw httpError(502, `连不上禅道（${url}）：${error instanceof Error ? error.message : String(error)}`)
    }
    this.absorb(response)
    const text = await response.text()
    return { status: response.status, text }
  }
}

async function login(settings) {
  const client = new ZenTaoClient(settings.baseUrl)
  const random = await client.request('/user-refreshRandom.html')
  const rand = random.text.trim().replace(/^["']|["']$/g, '')
  if (rand.length === 0 || /[<>{}]/.test(rand)) {
    throw httpError(502, `获取登录随机数失败（HTTP ${random.status}）`)
  }
  const body = new URLSearchParams({
    account: settings.account,
    password: md5(md5(settings.password) + rand),
    passwordStrength: '2',
    verifyRand: rand,
    keepLogin: '1',
    referer: '/zentao/',
    captcha: '',
  }).toString()
  const response = await client.request('/user-login.html', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
    body,
  })
  let data
  try {
    data = JSON.parse(response.text)
  } catch {
    throw httpError(502, `禅道登录响应无法解析（HTTP ${response.status}），请确认地址指向禅道站点。`)
  }
  if (data.result !== 'success') {
    throw httpError(401, `禅道登录失败：${data.message || '账号或密码不正确'}`, 'zentao-login-failed')
  }
  client.account = settings.account
  return client
}

/**
 * 列表分页：禅道只认 path-info 段（`?pageID=` 会被忽略，永远回第 1 页）。
 * 段序：type / param / orderBy / recTotal / recPerPage / pageID。
 */
async function fetchWorklistPage(client, module, page) {
  const response = await client.request(worklistPath(module, page))
  let outer
  try {
    outer = JSON.parse(response.text)
  } catch {
    return { expired: true }
  }
  if (outer === null || typeof outer !== 'object' || outer.status !== 'success' || typeof outer.data !== 'string') {
    return { expired: true }
  }
  try {
    return { data: JSON.parse(outer.data) }
  } catch {
    return { expired: true }
  }
}

/**
 * Build the path-info form of my/task and my/bug.  `param` is a real
 * positional argument and must be `0`, not an empty path segment.  Some
 * ZenTao versions accept the latter for tasks but return an empty Bug list.
 */
export function worklistPath(module, page, pageSize = PAGE_SIZE) {
  if (module !== 'task' && module !== 'bug') throw new TypeError(`unsupported worklist module: ${module}`)
  if (!Number.isInteger(page) || page < 1) throw new TypeError(`invalid worklist page: ${page}`)
  if (!Number.isInteger(pageSize) || pageSize < 1) throw new TypeError(`invalid worklist page size: ${pageSize}`)
  return `/my-work-${module}-assignedTo-0-id_desc-0-${pageSize}-${page}.json`
}

async function fetchJsonPage(client, pathname) {
  const response = await client.request(pathname)
  let outer
  try {
    outer = JSON.parse(response.text)
  } catch {
    return { expired: true }
  }
  if (outer === null || typeof outer !== 'object' || outer.status !== 'success' || typeof outer.data !== 'string') {
    return { expired: true }
  }
  try {
    return { data: JSON.parse(outer.data) }
  } catch {
    return { expired: true }
  }
}

async function collect(client, module, key) {
  const rows = []
  const seen = new Set()
  let users = {}
  let todoCount = null
  /** 禅道自己报的总条数，用来发现「取漏了」。 */
  let expected = 0
  let page = 1
  let pageTotal = 1
  while (page <= pageTotal && page <= MAX_PAGES) {
    const result = await fetchWorklistPage(client, module, page)
    if (result.expired) throw expiredError()
    const list = Array.isArray(result.data[key]) ? result.data[key] : []
    let added = 0
    for (const row of list) {
      if (row === null || typeof row !== 'object' || row.id === undefined) continue
      const id = String(row.id)
      if (seen.has(id)) continue
      seen.add(id)
      rows.push(row)
      added += 1
    }
    if (todoCount === null && result.data.todoCount) todoCount = result.data.todoCount
    if (result.data.users && typeof result.data.users === 'object') users = { ...users, ...result.data.users }
    const pager = result.data.pager !== null && typeof result.data.pager === 'object' ? result.data.pager : {}
    if (num(pager.recTotal) > expected) expected = num(pager.recTotal)
    const total = num(pager.pageTotal) || 1
    if (total > pageTotal) pageTotal = total
    if (added === 0) break
    page += 1
  }
  return { rows, users, todoCount, expected: expected > 0 ? expected : rows.length }
}

/* ------------------------------ 归一化 ------------------------------ */

function todayString() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function isOverdue(row) {
  const deadline = String(row.deadline ?? '')
  if (deadline.length < 10 || deadline.startsWith('0000') || deadline.startsWith('1969')) return false
  return deadline.slice(0, 10) < todayString()
}

function deadlineOf(row) {
  const deadline = String(row.deadline ?? '')
  if (deadline.length < 10 || deadline.startsWith('0000') || deadline.startsWith('1969')) return null
  return deadline.slice(0, 10)
}

function num(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function stripTags(value) {
  return String(value ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h\d)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function nameOf(users, account) {
  const key = String(account ?? '')
  if (key.length === 0) return ''
  const mapped = users[key]
  return typeof mapped === 'string' && mapped.length > 0 ? mapped : key
}

function taskRow(row, users, baseUrl, self) {
  const id = String(row.id)
  const members = Array.isArray(row.team)
    ? row.team.map((member) => nameOf(users, member && member.account)).filter((name) => name.length > 0)
    : String(row.teamMembers ?? '')
        .split(',')
        .map((name) => name.trim())
        .filter((name) => name.length > 0)
  const assignee = nameOf(users, row.assignedTo)
  return {
    id,
    name: String(row.name ?? '(未命名任务)'),
    status: String(row.status ?? ''),
    pri: String(row.pri ?? ''),
    project: String(row.projectName ?? ''),
    execution: String(row.executionName ?? ''),
    estimate: num(row.estimate),
    consumed: num(row.consumed),
    left: num(row.left),
    deadline: deadlineOf(row),
    overdue: isOverdue(row),
    openedBy: nameOf(users, row.openedBy),
    openedDate: String(row.openedDate ?? '').slice(0, 10),
    // 多人任务里把我自己过滤掉，只显示「其他人」
    members: members.filter((name) => name !== assignee && name !== self).slice(0, 4),
    assignee,
    url: `${baseUrl}/task-view-${id}.html`,
  }
}

function bugRow(row, users, baseUrl) {
  const id = String(row.id)
  return {
    id,
    title: String(row.title ?? '(无标题)'),
    status: String(row.status ?? ''),
    severity: String(row.severity ?? ''),
    pri: String(row.pri ?? ''),
    bugType: String(row.type ?? ''),
    product: String(row.productName ?? ''),
    openedBy: nameOf(users, row.openedBy),
    openedDate: String(row.openedDate ?? '').slice(0, 10),
    deadline: deadlineOf(row),
    overdue: isOverdue(row),
    assignee: nameOf(users, row.assignedTo),
    url: `${baseUrl}/bug-view-${id}.html`,
  }
}

function compose(settings, taskPage, bugPage) {
  const tasks = taskPage.rows
    .filter((row) => row.deleted !== '1' && row.deleted !== 1)
    .filter((row) => TASK_OPEN.has(String(row.status)))
    .map((row) => taskRow(row, taskPage.users, settings.baseUrl, settings.realname || settings.account))
    .sort((a, b) => num(a.pri || 9) - num(b.pri || 9) || Number(b.id) - Number(a.id))
  const bugs = bugPage.rows
    .filter((row) => row.deleted !== '1' && row.deleted !== 1)
    .filter((row) => BUG_OPEN.has(String(row.status)))
    .map((row) => bugRow(row, bugPage.users, settings.baseUrl))
    .sort(
      (a, b) =>
        num(a.severity || 9) - num(b.severity || 9) ||
        num(a.pri || 9) - num(b.pri || 9) ||
        Number(b.id) - Number(a.id),
    )

  const countBy = (list, key) => list.reduce((acc, row) => ((acc[row[key]] = (acc[row[key]] ?? 0) + 1), acc), {})
  const taskStatus = { wait: 0, doing: 0, pause: 0, ...countBy(tasks, 'status') }
  const bugStatus = { active: 0, resolved: 0, ...countBy(bugs, 'status') }

  return {
    ok: true,
    fetchedAt: new Date().toISOString(),
    account: settings.account,
    realname: settings.realname || settings.account,
    baseUrl: settings.baseUrl,
    links: {
      tasks: `${settings.baseUrl}/my-work-task-assignedTo.html`,
      bugs: `${settings.baseUrl}/my-work-bug-assignedTo.html`,
    },
    totals: {
      // 与面板实际列出的行数同口径；expected 是禅道 pager 报的总数，正常应相等，
      // 不相等就说明还有页面没取到（分页 / 权限变化），可以直接看出来而不是静默少算。
      tasks: tasks.length,
      bugs: bugs.length,
      expectedTasks: num(taskPage.expected) || tasks.length,
      expectedBugs: num(bugPage.expected) || bugs.length,
    },
    status: { tasks: taskStatus, bugs: bugStatus },
    stats: {
      estimate: round(tasks.reduce((sum, row) => sum + row.estimate, 0)),
      left: round(tasks.reduce((sum, row) => sum + row.left, 0)),
      consumed: round(tasks.reduce((sum, row) => sum + row.consumed, 0)),
      overdue: tasks.filter((row) => row.overdue).length + bugs.filter((row) => row.overdue).length,
      // 与 overdue 同口径：任务 + Bug 中今天到期的条数
      dueToday:
        tasks.filter((row) => row.deadline === todayString()).length +
        bugs.filter((row) => row.deadline === todayString()).length,
    },
    tasks,
    bugs,
  }
}

function round(value) {
  return Math.round(value * 10) / 10
}

/** 一条动态的稳定标识：id + 时间 + 动作类型。 */
function actionKey(action) {
  if (action === null || typeof action !== 'object') return ''
  return `${String(action.id ?? '')}|${String(action.date ?? '')}|${String(action.action ?? '')}`
}

function recentActions(actions, limit = 6) {
  const list = actions !== null && typeof actions === 'object' ? Object.values(actions) : []
  return list
    .filter((action) => action !== null && typeof action === 'object')
    .slice()
    .sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')))
    .slice(0, limit)
    .map((action) => ({
      date: String(action.date ?? ''),
      actor: String(action.actor ?? ''),
      label: ACTION_LABEL[action.action] || String(action.action ?? ''),
      comment: stripTags(action.comment).slice(0, 240),
    }))
}

function composeTaskDetail(settings, id, data) {
  const task = data && typeof data.task === 'object' && data.task !== null ? data.task : {}
  const users = data && typeof data.users === 'object' && data.users !== null ? data.users : {}
  // task-view.json 里没有 projectName/executionName，执行对象才有 name；拿它兜底
  const exec = data && typeof data.execution === 'object' && data.execution !== null ? data.execution : {}
  const rawTeam = task.team
  const team = Array.isArray(rawTeam)
    ? rawTeam
    : rawTeam !== null && typeof rawTeam === 'object'
      ? Object.values(rawTeam)
      : []
  const rawActions = data && data.actions !== undefined ? data.actions : null
  const mine = myTeamRow(task, settings.account)
  return {
    ok: true,
    type: 'task',
    id: String(id),
    name: String(task.name ?? ''),
    status: String(task.status ?? ''),
    pri: String(task.pri ?? ''),
    mode: String(task.mode ?? ''),
    estimate: num(task.estimate),
    consumed: num(task.consumed),
    left: num(task.left),
    deadline: deadlineOf(task),
    assignee: nameOf(users, task.assignedTo),
    project: String(task.projectName ?? exec.projectName ?? ''),
    execution: String(task.executionName ?? exec.name ?? ''),
    description: stripTags(task.desc).slice(0, 4000),
    /** 附件只给名字和大小，够判断「要不要去看原件」。 */
    files: (Array.isArray(task.files) ? task.files : [])
      .filter((file) => file !== null && typeof file === 'object')
      .map((file) => ({ name: String(file.title ?? file.name ?? ''), size: num(file.size) })),
    team: team
      .filter((member) => member !== null && typeof member === 'object')
      .map((member) => ({
        account: String(member.account ?? ''),
        name: nameOf(users, member.account),
        mine: member.account === settings.account,
        estimate: num(member.estimate),
        consumed: num(member.consumed),
        left: num(member.left),
        status: String(member.status ?? ''),
      })),
    /** 我在多人任务里的那一份；单人任务为 null。 */
    my:
      mine === null
        ? null
        : {
            status: String(mine.status ?? ''),
            estimate: num(mine.estimate),
            consumed: num(mine.consumed),
            left: num(mine.left),
          },
    actions: recentActions(rawActions),
    url: `${settings.baseUrl}/task-view-${id}.html`,
  }
}

function composeBugDetail(settings, id, data) {
  const bug = data && typeof data.bug === 'object' && data.bug !== null ? data.bug : {}
  const users = data && typeof data.users === 'object' && data.users !== null ? data.users : {}
  const product =
    (data.bugProducts && data.bugProducts[bug.product]) ||
    (data.product && data.product.name) ||
    bug.productName ||
    ''
  return {
    ok: true,
    type: 'bug',
    id: String(id),
    title: String(bug.title ?? ''),
    status: String(bug.status ?? ''),
    severity: String(bug.severity ?? ''),
    pri: String(bug.pri ?? ''),
    // 注意：type 是给调用方判类型的（'bug'），禅道自己的 Bug 类型放 bugType，别覆盖
    bugType: String(bug.type ?? ''),
    product: String(product),
    openedBy: nameOf(users, bug.openedBy),
    openedDate: String(bug.openedDate ?? '').slice(0, 19),
    assignee: nameOf(users, bug.assignedTo),
    deadline: deadlineOf(bug),
    description: stripTags(bug.steps).slice(0, 4000),
    actions: recentActions(data && data.actions),
    url: `${settings.baseUrl}/bug-view-${id}.html`,
  }
}
