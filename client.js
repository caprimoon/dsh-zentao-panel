/**
 * 禅道面板 · Client 半。
 *
 * 侧栏：sidebar.panellist 注册 id=zentao（order 60，排在【记忆】的 50 之后）。
 * 主面板：main 槽 key=zentao；数据来自 Host 半的 /api/zentao-panel/*。
 * 视觉全部走 --dsw-alias-* 主题令牌，浅色/深色跟随宿主。
 */

window.__ModuleLoader__.load({
  id: 'dsh-zentao-panel',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'zentao-panel'
    const PANEL_ID = 'zentao'
    const API = '/api/zentao-panel'
    /** 面板可见时的自动刷新间隔（Host 侧另有 30s 缓存）。 */
    const REFRESH_MS = 5 * 60 * 1000
    /** 侧栏角标刷新间隔：比面板慢，且不可见时不拉。 */
    const BADGE_REFRESH_MS = 10 * 60 * 1000
    /** 已读单号：用来判断哪些是「新指派」。 */
    const SEEN_KEY = 'dsh-zentao-panel:seen'

    function readSeen() {
      try {
        const raw = window.localStorage.getItem(SEEN_KEY)
        const parsed = raw === null ? null : JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return null
        return {
          tasks: Array.isArray(parsed.tasks) ? parsed.tasks.map(String) : [],
          bugs: Array.isArray(parsed.bugs) ? parsed.bugs.map(String) : [],
          baseline: parsed.baseline === true,
        }
      } catch {
        return null
      }
    }

    function writeSeen(tasks, bugs) {
      try {
        window.localStorage.setItem(
          SEEN_KEY,
          JSON.stringify({ tasks: tasks.map(String), bugs: bugs.map(String), baseline: true }),
        )
      } catch {
        /* 隐私模式下写不进去就算了，只是没有「新」标记 */
      }
    }

    /**
     * 任务/项目名关键字 → 工作区文件夹名。开工时按这张表挑工作区，
     * 命中不了就先按「工作区名直接出现在标题里」兜一次，再不行走当前工作区。
     * 新增项目就加一行：{ keywords: ['关键字'], folder: '文件夹名' }。
     */
    /** 兜底映射表：留空，真实映射由宿主设置页下发（settings.workspaces）。 */
    const PROJECT_WORKSPACES = []

    function folderOf(path) {
      return String(path ?? '').split(/[\\/]/).filter(Boolean).pop() ?? ''
    }

    /**
     * 从已知会话反推工作区：workspaceId → 它出现过的所有目录名。
     * 同一个工作区可能有 worktree 之类的多个 cwd，所以按列表收集而不是只留第一个。
     * 已知限制：从来没有会话的工作区看不到，这类会退回当前工作区。
     */
    function workspaceIndex(sessions) {
      const byId = sessions?.list?.getSnapshot?.()?.byId
      if (byId === null || typeof byId !== 'object') return []
      const map = new Map()
      for (const row of Object.values(byId)) {
        if (row === null || typeof row !== 'object') continue
        const id = row.workspaceId
        const cwd = row.cwd
        if (id === undefined || id === null || typeof cwd !== 'string' || cwd.length === 0) continue
        const folder = folderOf(cwd)
        if (folder.length === 0) continue
        const entry = map.get(id)
        if (entry === undefined) map.set(id, { workspaceId: id, cwd, folders: [folder] })
        else if (!entry.folders.includes(folder)) entry.folders.push(folder)
      }
      return [...map.values()]
    }

    function findByFolder(spaces, folder) {
      const target = String(folder || '').toLowerCase()
      if (target.length === 0) return null
      return (
        spaces.find((space) => space.folders.some((name) => name.toLowerCase() === target)) ??
        spaces.find((space) => space.folders.some((name) => name.toLowerCase().includes(target))) ??
        null
      )
    }

    /**
     * 单个关键字是否命中。
     *
     * 一个关键字里可以用 `+` 连接多个词，表示**必须同时出现**：
     * `东浩+大屏` 只匹配「【东浩智创】大屏」，不会把其它东浩项目一起吞掉。
     * 逗号分隔的多个关键字之间仍是「任选其一」（OR）。
     * 关键字本身带加号（`c++`、`1+1`）时按整串字面匹配，不会被拆成单字。
     */
    function keywordMatches(keyword, haystack) {
      const raw = String(keyword ?? '')
        .toLowerCase()
        .trim()
      if (raw.length === 0) return false
      const parts = raw
        .split(/[+＋]/)
        .map((part) => part.trim())
        .filter((part) => part.length > 0)
      // 没有 +：普通包含；有单个字片段（c++、1+1 这种关键字本身带加号）：按整串字面匹配
      if (parts.length <= 1 || parts.some((part) => part.length < 2)) return haystack.includes(raw)
      return parts.every((part) => haystack.includes(part))
    }

    /** 这一行的任一关键字命中即算命中。 */
    function ruleMatches(rule, haystack) {
      const list = rule !== null && rule !== undefined && Array.isArray(rule.keywords) ? rule.keywords : []
      return list.some((keyword) => keywordMatches(keyword, haystack))
    }

    /**
     * 把第 from 行搬到第 to 行。映射是「按顺序先中先得」，所以顺序本身就是优先级。
     * 越界或原地不动时原样返回，调用方不必先做校验。
     */
    function reorderRows(rows, from, to) {
      if (!Array.isArray(rows)) return rows
      if (from === to || from < 0 || to < 0 || from >= rows.length || to >= rows.length) return rows
      const next = [...rows]
      const [moved] = next.splice(from, 1)
      next.splice(to, 0, moved)
      return next
    }

    /** 映射行的稳定键：拖拽重排时 React 移动节点而不是重建，别用 index 当 key。 */
    function rowKey() {
      return `r${Math.random().toString(36).slice(2, 9)}`
    }

    /**
     * 决定开工落在哪个工作区。
     *
     * 关键字一旦命中就**锁定这条规则**：对应工作区不存在时直接回落默认工作区，
     * 不再往下试别的关键字 —— 否则前一个项目找不到会一路漏到后面无关的项目上。
     * 需要「几条同时满足」时，把词用 `+` 写进同一个关键字（`东浩+大屏`）。
     *
     * 返回 { status: 'matched' | 'missing' | 'none', folder, workspaceId, fallback }
     */
    function resolveTarget(spaces, row, mapping, defaultFolder) {
      const haystack = [row.name, row.title, row.project, row.execution, row.product]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      const rules = Array.isArray(mapping) && mapping.length > 0 ? mapping : PROJECT_WORKSPACES
      let wanted = ''
      if (haystack.length > 0) {
        for (const rule of rules) {
          if (!ruleMatches(rule, haystack)) continue
          wanted = String(rule.folder || '')
          break
        }
        if (wanted.length === 0) {
          // 标题里直接写了工作区目录名的情况
          const direct = spaces.find((space) =>
            space.folders.some((name) => name.length >= 6 && haystack.includes(name.toLowerCase())),
          )
          if (direct !== undefined) {
            return { status: 'matched', folder: direct.folders[0], workspaceId: direct.workspaceId, fallback: '' }
          }
        }
      }
      if (wanted.length > 0) {
        const hit = findByFolder(spaces, wanted)
        if (hit !== null) {
          return { status: 'matched', folder: hit.folders[0], workspaceId: hit.workspaceId, fallback: '' }
        }
      }
      // 没命中，或命中但工作区不存在 → 默认工作区（没配就是当前工作区）
      const fallbackSpace = findByFolder(spaces, defaultFolder)
      return {
        status: wanted.length > 0 ? 'missing' : 'none',
        folder: wanted,
        workspaceId: fallbackSpace === null ? null : fallbackSpace.workspaceId,
        fallback: fallbackSpace === null ? '' : fallbackSpace.folders[0],
      }
    }

    /** 一键开工：把任务上下文写成一段可直接发送的请求。 */
    function buildPrompt(t, type, row) {
      const lines = []
      if (type === 'bug') {
        lines.push(`禅道 Bug #${row.id}：${row.title}`)
        lines.push(
          `产品：${row.product || '—'} · 状态：${statusLabel(t, 'bug', row.status)} · 严重度 S${row.severity || '—'} · 优先级 P${row.pri || '—'}`,
        )
      } else {
        lines.push(`禅道任务 #${row.id}：${row.name}`)
        lines.push(
          `项目/执行：${[row.project, row.execution].filter(Boolean).join(' / ') || '—'} · 状态：${statusLabel(t, 'task', row.status)} · 优先级 P${row.pri || '—'} · 剩余 ${hours(row.left)}`,
        )
      }
      if (row.deadline) lines.push(`截止：${row.deadline}${row.overdue ? '（已逾期）' : ''}`)
      lines.push(`链接：${row.url}`)
      lines.push('')
      lines.push(type === 'bug' ? '先帮我定位这个 Bug 的原因，给出修复方案。' : '先帮我看这条任务，拆解成可执行的步骤再动手。')
      return lines.join('\n')
    }

    /* ----------------------------- 文案 ----------------------------- */

    const zh = {
      panel: '禅道',
      title: '禅道',
      refresh: '刷新',
      refreshTip: '重新从禅道取数',
      openInZentao: '在禅道打开',
      statTasks: '未完成任务',
      statBugs: '未关闭 Bug',
      statLeft: '剩余工时',
      statOverdue: '逾期',
      tabTasks: '任务',
      tabBugs: 'Bug',
      tabSettings: '设置',
      search: '搜索编号、标题、项目、指派',
      filterAll: '全部',
      sortBy: '排序',
      sortPri: '优先级',
      sortSeverity: '严重度',
      sortDeadline: '截止日期',
      sortLeft: '剩余工时',
      sortId: '单号',
      emptyTasks: '没有未完成的任务',
      emptyBugs: '没有未关闭的 Bug',
      emptyFiltered: '没有符合条件的记录',
      loading: '正在读取禅道…',
      loadFailed: '读取禅道失败',
      failHint: '请确认禅道地址与内网/VPN 连接；账号配置请在「设置」页填写，或设置环境变量 ZENTAO_ACCOUNT / ZENTAO_PASSWORD。',
      retry: '重试',
      deadline: '截止',
      todayDue: '今天到期',
      overdue: '已逾期',
      overrun: '超支',
      left: '剩余',
      consumed: '已耗',
      estimate: '预计',
      assignee: '指派给',
      openedBy: '创建人',
      project: '项目 / 执行',
      product: '所属产品',
      severity: '严重度',
      pri: '优先级',
      status: '状态',
      description: '描述',
      noDescription: '（没有填写描述）',
      team: '多人分工',
      member: '成员',
      actions: '最近动态',
      detailLoading: '正在读取详情…',
      detailFailed: '详情读取失败',
      copyId: '复制编号',
      copied: '已复制',
      updatedAt: '取数于',
      statusWait: '未开始',
      statusDoing: '进行中',
      statusPause: '已暂停',
      statusActive: '激活',
      statusResolved: '已解决',
      footerHint: '写回走禅道页面同款表单接口：提交前先给你看计划，提交后回读确认，不会盲写。',
      members: '协作',
      ops: '操作',
      finishTitle: '完成任务',
      finishHours: '本次消耗工时',
      finishNote: '备注（可选，写进完成记录）',
      commentTitle: '加备注',
      resolve: '解决',
      resolveTitle: '解决 Bug',
      resolutionLabel: '解决方案',
      buildLabel: '解决版本',
      buildNone: '（不指定）',
      duplicateLabel: '重复的 Bug 号',
      resolveOnlyActive: '只有「激活」状态的 Bug 才能解决',
      resolveRequired: '请先选一个解决方案',
      resolveFormLoading: '正在读取禅道的解决方案选项…',
      commentText: '备注内容',
      preview: '预览并提交',
      planHint: '先看计划，这一步不会写入禅道',
      confirmSubmit: '确认提交',
      cancel: '取消',
      submitting: '提交中…',
      planTitle: '将要提交',
      doneTitle: '已完成',
      pendingConfirm: '已提交 · 待确认',
      verifiedNote: '已回读确认生效',
      unverifiedNote: '已提交，但回读未确认，请到禅道看一眼',
      writeFailed: '提交失败',
      needText: '请先填写内容',
      hoursRequired: '请填写本次消耗工时（可以填 0）',
      newBadge: '新',
      newAssigned: '条新指派',
      markRead: '全部标记已读',
      kickoff: '开工',
      kickoffUnavailable: '当前环境开不了新会话',
      kickoffHint: '在当前工作区开新会话，把这条的上下文填进草稿（不会自动发送）',
      kickoffHere: '开工：在当前工作区开新会话',
      kickoffAt: '开工：将开在 ',
      kickoffMissingPre: '开工：',
      kickoffMissingMid: ' 还不是本机的工作区，改用 ',
      kickoffCurrent: '当前工作区',
      kickoffDefault: '开工：默认工作区 ',
      myDoneTip: '你在该任务的分工已完成',
      autoRefreshHint: '每 5 分钟自动刷新',
      multiOnlyMine: '多人任务：只结束你这一份分工',
      myPart: '我的分工',
      meTag: '我',
      totalLabel: '合计',
      noticeClose: '关闭',
      setConn: '禅道连接',
      setBaseUrl: '禅道地址',
      setAccount: '账号',
      setPassword: '密码',
      setPasswordKeep: '已存过，留空表示不修改',
      setPasswordStoredCred: '已存在系统凭证里，留空表示不修改',
      setPasswordStoredFile: '已存在设置文件里，留空表示不修改',
      setClearPassword: '清除已存密码',
      setSave: '保存',
      setReload: '重新读取',
      setupTitle: '先连上禅道',
      setupTitleRetry: '登录没通过，改一下再试',
      setupIntro: '这个插件读写的是你自己的禅道账号：填一次地址、账号与密码就能用。密码会存进 DSH 的系统凭证，其余写在本机设置文件里；之后随时可以在「设置」页改。',
      setSaved: '已保存',
      setSaveFailed: '保存失败',
      setEffective: '当前生效',
      setLoading: '正在读取设置…',
      setMapping: '开工工作区映射',
      setDefaultWs: '默认开工工作区（留空 = 当前工作区）',
      setDefaultWsPlaceholder: '例如 my-web-project',
      setMappingHint: '任务标题、项目或产品名里出现关键字，就切到对应工作区开新会话；都没命中就用当前工作区。逗号分隔的关键字任一命中即可；要几个词同时出现才算命中，用 + 连成一个关键字（如「东浩+大屏」）。按顺序先中先得，所以更具体的行放前面。',
      setMappingEmpty: '还没有映射，点「添加一条」开始',
      setWorkspaceCount: '本机已识别工作区：',
      setNotFound: '未找到',
      setNotFoundHint: '这个文件夹还不是 DSH 的工作区，开工时会回落到默认工作区；在 DSH 里打开一次该目录后就会识别。',
      setKeywords: '关键字（逗号分隔）',
      setFolder: '工作区文件夹名',
      setAddRow: '添加一条',
      setRemove: '删除这条',
      setReorder: '拖动排序（也可聚焦后按 ↑ ↓），越靠前越先命中，改完记得点保存',
      setRestoreDefault: '恢复默认映射',
      setFile: '配置文件',
      setEnvHint: '也可以用环境变量 ZENTAO_BASE_URL / ZENTAO_ACCOUNT / ZENTAO_PASSWORD 覆盖，环境变量优先级更高。',
      needFolder: '每条映射的关键字和工作区都要填',
    }

    const en = {
      panel: 'ZenTao',
      title: 'ZenTao',
      refresh: 'Refresh',
      refreshTip: 'Fetch the latest data from ZenTao',
      openInZentao: 'Open in ZenTao',
      statTasks: 'Open tasks',
      statBugs: 'Open Bugs',
      statLeft: 'Hours left',
      statOverdue: 'Overdue',
      tabTasks: 'Tasks',
      tabBugs: 'Bugs',
      tabSettings: 'Settings',
      search: 'Search id, title, project, assignee',
      filterAll: 'All',
      sortBy: 'Sort',
      sortPri: 'Priority',
      sortSeverity: 'Severity',
      sortDeadline: 'Due date',
      sortLeft: 'Hours left',
      sortId: 'ID',
      emptyTasks: 'No open tasks',
      emptyBugs: 'No open Bugs',
      emptyFiltered: 'Nothing matches the filters',
      loading: 'Reading ZenTao…',
      loadFailed: 'Could not read ZenTao',
      failHint: 'Check the ZenTao address and your internal network or VPN; set the account on the Settings tab, or use the ZENTAO_ACCOUNT / ZENTAO_PASSWORD environment variables.',
      retry: 'Retry',
      deadline: 'Due',
      todayDue: 'Due today',
      overdue: 'Overdue',
      overrun: 'Over',
      left: 'Left',
      consumed: 'Spent',
      estimate: 'Estimate',
      assignee: 'Assigned to',
      openedBy: 'Created by',
      project: 'Project / Execution',
      product: 'Product',
      severity: 'Severity',
      pri: 'Priority',
      status: 'Status',
      description: 'Description',
      noDescription: '(no description)',
      team: 'Team split',
      member: 'Member',
      actions: 'Recent activity',
      detailLoading: 'Loading details…',
      detailFailed: 'Could not load details',
      copyId: 'Copy ID',
      copied: 'Copied',
      updatedAt: 'Fetched',
      statusWait: 'Not started',
      statusDoing: 'In progress',
      statusPause: 'Paused',
      statusActive: 'Active',
      statusResolved: 'Resolved',
      footerHint: 'Writes use the same form endpoints as the ZenTao page: you see the plan first, and the result is read back.',
      members: 'With',
      ops: 'Actions',
      finishTitle: 'Finish task',
      finishHours: 'Hours spent',
      finishNote: 'Note (optional, saved with the finish)',
      commentTitle: 'Add comment',
      resolve: 'Resolve',
      resolveTitle: 'Resolve Bug',
      resolutionLabel: 'Resolution',
      buildLabel: 'Resolved build',
      buildNone: '(none)',
      duplicateLabel: 'Duplicate of Bug',
      resolveOnlyActive: 'Only active Bugs can be resolved',
      resolveRequired: 'Pick a resolution first',
      resolveFormLoading: 'Reading resolution options from ZenTao…',
      commentText: 'Comment',
      preview: 'Preview',
      planHint: 'Review the plan first; this step writes nothing',
      confirmSubmit: 'Submit',
      cancel: 'Cancel',
      submitting: 'Submitting…',
      planTitle: 'About to submit',
      doneTitle: 'Done',
      pendingConfirm: 'Submitted · unconfirmed',
      verifiedNote: 'Confirmed by reading it back',
      unverifiedNote: 'Submitted, but the read-back did not confirm it; check ZenTao',
      writeFailed: 'Submit failed',
      needText: 'Fill in the content first',
      hoursRequired: 'Enter the hours spent (0 is allowed)',
      newBadge: 'new',
      newAssigned: 'new assignments',
      markRead: 'Mark all read',
      kickoff: 'Start',
      kickoffUnavailable: 'Cannot open a new Session here',
      kickoffHint: 'Open a new Session in the current workspace with this ticket pre-filled (not sent)',
      kickoffHere: 'Start: opens a new Session in the current workspace',
      kickoffAt: 'Start: opens ',
      kickoffMissingPre: 'Start: ',
      kickoffMissingMid: ' is not a workspace on this machine; using ',
      kickoffCurrent: 'the current workspace',
      kickoffDefault: 'Start: default workspace ',
      myDoneTip: 'Your part of this task is already finished',
      autoRefreshHint: 'Refreshes every 5 minutes',
      multiOnlyMine: 'Multi-person task: only your own part is finished',
      myPart: 'My part',
      meTag: 'me',
      totalLabel: 'Total',
      noticeClose: 'Dismiss',
      setConn: 'ZenTao connection',
      setBaseUrl: 'ZenTao URL',
      setAccount: 'Account',
      setPassword: 'Password',
      setPasswordKeep: 'Already stored; leave blank to keep',
      setPasswordStoredCred: 'Stored in system credentials; leave blank to keep',
      setPasswordStoredFile: 'Stored in the settings file; leave blank to keep',
      setClearPassword: 'Clear stored password',
      setSave: 'Save',
      setReload: 'Reload',
      setupTitle: 'Connect ZenTao first',
      setupTitleRetry: 'Sign-in failed — adjust and retry',
      setupIntro: 'This plugin reads and writes with your own ZenTao account. Enter the URL, account and password once to start; the password goes to system credentials and the rest to a local settings file. You can change them on the Settings tab later.',
      setSaved: 'Saved',
      setSaveFailed: 'Save failed',
      setEffective: 'In effect',
      setLoading: 'Reading settings…',
      setMapping: 'Start workspace mapping',
      setDefaultWs: 'Default workspace for Start (blank = current workspace)',
      setDefaultWsPlaceholder: 'e.g. my-web-project',
      setMappingHint: 'When a keyword appears in the task title, project or product, Start opens the mapped workspace; otherwise the current workspace is used. Comma-separated keywords match any one; join words with + when all must appear (e.g. "acme+dashboard"). First match wins, so keep the more specific rows first.',
      setMappingEmpty: 'No mappings yet — use Add row',
      setWorkspaceCount: 'Workspaces found on this machine:',
      setNotFound: 'not found',
      setNotFoundHint: 'This folder is not a DSH workspace yet, so Start falls back to the default workspace. Open the directory once in DSH and it will be recognised.',
      setKeywords: 'Keywords (comma separated)',
      setFolder: 'Workspace folder',
      setAddRow: 'Add row',
      setRemove: 'Remove row',
      setReorder: 'Drag to reorder (or focus and press ↑ / ↓); earlier rows match first, then save',
      setRestoreDefault: 'Restore defaults',
      setFile: 'Settings file',
      setEnvHint: 'ZENTAO_BASE_URL / ZENTAO_ACCOUNT / ZENTAO_PASSWORD environment variables also work and take precedence.',
      needFolder: 'Every row needs both keywords and a workspace',
    }

    /* ----------------------------- 图标 ----------------------------- */

    const ICONS = {
      // 侧栏入口：方形对勾，18px 下比「夹板+对勾」干净得多
      checkBox: [
        'M6.2 3.6h11.6A2.6 2.6 0 0 1 20.4 6.2v11.6a2.6 2.6 0 0 1-2.6 2.6H6.2a2.6 2.6 0 0 1-2.6-2.6V6.2a2.6 2.6 0 0 1 2.6-2.6Z',
        'm8.3 12.2 2.7 2.7 5-5.6',
      ],
      play: ['M8 5.2v13.6l11-6.8Z'],
      plus: ['M12 5v14', 'M5 12h14'],
      refresh: ['M20 12a8 8 0 1 1-2.3-5.7', 'M20 4v4.5h-4.5'],
      search: ['M10.8 18a7.2 7.2 0 1 0 0-14.4 7.2 7.2 0 0 0 0 14.4Z', 'm20 20-4.1-4.1'],
      external: ['M14 4h6v6', 'M20 4 11 13', 'M18 14.5V19a1.5 1.5 0 0 1-1.5 1.5H5.5A1.5 1.5 0 0 1 4 19V7.5A1.5 1.5 0 0 1 5.5 6h4.6'],
      chevron: ['m9 6 6 6-6 6'],
      clock: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M12 7.5V12l3.2 2'],
      bug: ['M9 6a3 3 0 0 1 6 0', 'M6.5 9h11v4.5a5.5 5.5 0 0 1-11 0V9Z', 'M4 11h2.5M17.5 11H20M4.6 16h2.6M16.8 16h2.6M12 15v6'],
      task: ['M5 6.5h8M5 12h8M5 17.5h5', 'm16 8.2 1.7 1.7 3-3.2'],
    }

    function Icon({ name, size = 16 }) {
      const paths = ICONS[name] || []
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        paths.map((d, index) => h('path', { key: index, d })),
      )
    }

    /* ---------------------------- 工具函数 ---------------------------- */

    const TASK_STATUS = { wait: 'statusWait', doing: 'statusDoing', pause: 'statusPause' }
    const BUG_STATUS = { active: 'statusActive', resolved: 'statusResolved' }

    function statusLabel(t, type, status) {
      const key = (type === 'bug' ? BUG_STATUS : TASK_STATUS)[status]
      return key ? t(key) : status || '—'
    }

    function statusTone(status) {
      if (status === 'doing') return 'accent'
      if (status === 'pause') return 'warn'
      if (status === 'active') return 'danger'
      if (status === 'resolved') return 'ok'
      return 'idle'
    }

    function priTone(value) {
      const level = Number(value)
      if (level === 1) return 'danger'
      if (level === 2) return 'warn'
      if (level === 3) return 'accent'
      return 'idle'
    }

    function severityTone(value) {
      const level = Number(value)
      if (level <= 1) return 'danger'
      if (level === 2) return 'warn'
      if (level === 3) return 'accent'
      return 'idle'
    }

    function hours(value) {
      const parsed = Number(value)
      if (value === null || value === undefined || !Number.isFinite(parsed)) return '—'
      if (parsed === 0) return '0h'
      return `${Number.isInteger(parsed) ? parsed : parsed.toFixed(1)}h`
    }

    function dayLabel(t, deadline) {
      if (!deadline) return null
      const today = new Date()
      const pad = (value) => String(value).padStart(2, '0')
      const todayText = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`
      const short = deadline.slice(5).replace('-', '/')
      if (deadline === todayText) return t('todayDue')
      if (deadline < todayText) return `${t('overdue')} ${short}`
      return short
    }

    function clockText(iso) {
      if (!iso) return ''
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return ''
      const pad = (value) => String(value).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    function stampText(value) {
      return String(value ?? '').slice(5, 16).replace('T', ' ')
    }

    function sortRows(rows, type, sort) {
      const copy = rows.slice()
      const pri = (row) => Number(row.pri) || 9
      const due = (row) => (row.deadline ? row.deadline : '9999-99-99')
      if (sort === 'deadline') return copy.sort((a, b) => due(a).localeCompare(due(b)) || pri(a) - pri(b))
      if (sort === 'left') return copy.sort((a, b) => (Number(b.left) || 0) - (Number(a.left) || 0))
      if (sort === 'id') return copy.sort((a, b) => Number(b.id) - Number(a.id))
      if (type === 'bug') {
        if (sort === 'pri') return copy.sort((a, b) => pri(a) - pri(b) || Number(b.id) - Number(a.id))
        return copy.sort(
          (a, b) =>
            (Number(a.severity) || 9) - (Number(b.severity) || 9) ||
            pri(a) - pri(b) ||
            Number(b.id) - Number(a.id),
        )
      }
      return copy.sort((a, b) => pri(a) - pri(b) || Number(b.id) - Number(a.id))
    }

    /** 把「宿主回了 200 但内容不是 JSON」这类情况说清楚，别只报一个状态码。 */
    function describeBadResponse(response, text) {
      const trimmed = String(text ?? '').replace(/\s+/g, ' ').trim()
      let parsed = null
      try {
        parsed = trimmed.length === 0 ? null : JSON.parse(trimmed)
      } catch {
        parsed = null
      }
      const kind =
        /^<!doctype html|^<html/i.test(trimmed)
          ? 'HTML 页面（路由可能没注册）'
          : trimmed.length === 0
            ? '空响应'
            : parsed !== null
              ? 'JSON 但缺少 ok 标记'
              : '非 JSON'
      return `HTTP ${response.status} · ${kind}${trimmed.length > 0 ? ` · ${trimmed.slice(0, 120)}` : ''}`
    }

    async function readJson(url, signal) {
      const response = await fetch(url, { headers: { 'cache-control': 'no-store' }, signal })
      const text = await response.text()
      let payload = null
      try {
        payload = JSON.parse(text)
      } catch {
        payload = null
      }
      if (!response.ok || payload === null || payload.ok !== true) {
        const detail = payload !== null && payload.error ? payload.error : describeBadResponse(response, text)
        const failure = new Error(detail)
        if (payload !== null && typeof payload.code === 'string') failure.code = payload.code
        throw failure
      }
      return payload
    }

    /* ---------------------------- 小部件 ---------------------------- */

    function Badge({ tone, text, title }) {
      return h('span', { className: 'ztp-badge', 'data-tone': tone, title }, text)
    }

    function StatCard({ label, value, hint, tone }) {
      return h(
        'div',
        { className: 'ztp-stat', 'data-tone': tone || 'plain' },
        h('span', { className: 'ztp-stat-label' }, label),
        h('strong', { className: 'ztp-stat-value' }, value),
        hint ? h('span', { className: 'ztp-stat-hint' }, hint) : null,
      )
    }

    /** 写回区：开工（开新会话草稿）、完成任务、加备注。三步式：表单 → 计划 → 提交。 */
    function WriteOps({ t, type, row, detail, openDraft, targetWorkspace, onDone, extra }) {
      const [mode, setMode] = React.useState(null)
      const [phase, setPhase] = React.useState('form')
      const [hoursInput, setHoursInput] = React.useState('')
      const [note, setNote] = React.useState('')
      const [text, setText] = React.useState('')
      const [plan, setPlan] = React.useState(null)
      const [result, setResult] = React.useState(null)
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [kickoffBusy, setKickoffBusy] = React.useState(false)
      /** 解决 Bug 用：从禅道真实表单读到的选项。 */
      const [resolveOptions, setResolveOptions] = React.useState(null)
      const [resolution, setResolution] = React.useState('')
      const [resolvedBuild, setResolvedBuild] = React.useState('')
      const [duplicateBug, setDuplicateBug] = React.useState('')

      const myDone = detail.my !== null && detail.my !== undefined && detail.my.status === 'done'
      const closed = ['done', 'closed', 'canceled'].includes(String(detail.status)) || myDone
      const resolveBlocked = type !== 'bug' || String(detail.status) !== 'active'

      const reset = () => {
        setMode(null)
        setPhase('form')
        setPlan(null)
        setResult(null)
        setError('')
        setNote('')
        setText('')
        setDuplicateBug('')
      }

      const open = (next) => {
        reset()
        setNotice('')
        setMode(next)
        if (next === 'finish') {
          // 多人任务优先用「我这一份」的剩余工时；单人任务才用任务合计
          const mine = detail.my !== null && detail.my !== undefined ? detail.my : null
          const base = mine === null ? Number(detail.left) || 0 : Number(mine.left) || 0
          const suggest = base > 0 ? base : 0
          setHoursInput(String(suggest))
        }
        if (next === 'resolve') {
          setResolveOptions(null)
          setResolution('')
          setResolvedBuild('')
          void (async () => {
            try {
              const data = await readJson(`${API}/bug-resolve-form?id=${encodeURIComponent(row.id)}`)
              setResolveOptions(data)
              setResolution(data.defaultResolution || '')
              setResolvedBuild(data.defaultBuild || '')
            } catch (failure) {
              setError(failure instanceof Error ? failure.message : String(failure))
              setPhase('error')
            }
          })()
        }
      }

      const kickoff = () => {
        if (kickoffBusy) return
        setKickoffBusy(true)
        const outcome = typeof openDraft === 'function' ? openDraft(buildPrompt(t, type, row), row) : 'unavailable'
        // 成功会直接把 UI 切到新会话，这里只兜住失败
        setNotice(outcome === 'ok' ? '' : t('kickoffUnavailable'))
        setKickoffBusy(false)
      }

      const target = typeof targetWorkspace === 'function' ? targetWorkspace(row) : null
      const targetHint = (() => {
        if (target === null || target === undefined) return t('kickoffHere')
        if (target.status === 'matched') return `${t('kickoffAt')}${target.folder}`
        if (target.status === 'missing') {
          return `${t('kickoffMissingPre')}${target.folder}${t('kickoffMissingMid')}${target.fallback || t('kickoffCurrent')}`
        }
        return target.fallback ? `${t('kickoffDefault')}${target.fallback}` : t('kickoffHere')
      })()

      const submit = async (dryRun) => {
        if (mode === 'comment' && text.trim().length === 0) {
          setError(t('needText'))
          return
        }
        if (mode === 'finish') {
          const parsed = Number(hoursInput)
          if (String(hoursInput).trim().length === 0 || !Number.isFinite(parsed) || parsed < 0) {
            setError(t('hoursRequired'))
            return
          }
        }
        if (mode === 'resolve' && resolution.length === 0) {
          setError(t('resolveRequired'))
          return
        }
        const url =
          mode === 'finish' ? `${API}/task-finish` : mode === 'resolve' ? `${API}/bug-resolve` : `${API}/comment`
        const body =
          mode === 'finish'
            ? { id: row.id, hours: Number(hoursInput), note, dryRun }
            : mode === 'resolve'
              ? {
                  id: row.id,
                  resolution,
                  resolvedBuild,
                  duplicateBug: resolution === 'duplicate' ? duplicateBug : '',
                  comment: note,
                  dryRun,
                }
              : { type, id: row.id, text, dryRun }
        setPhase('busy')
        setError('')
        try {
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
          const text = await response.text()
          let payload = null
          try {
            payload = JSON.parse(text)
          } catch {
            payload = null
          }
          if (!response.ok || payload === null || payload.ok !== true) {
            throw new Error(payload !== null && payload.error ? payload.error : describeBadResponse(response, text))
          }
          if (dryRun) {
            setPlan(payload)
            setPhase('plan')
            return
          }
          setResult(payload)
          setPhase('done')
          const verified = payload.verified === true
          onDone({
            title: verified ? t('doneTitle') : t('pendingConfirm'),
            detail:
              mode === 'finish'
                ? `#${row.id} · ${payload.after ? `${t('myPart')} ${payload.after.myStatus || '—'} · ${t('consumed')} ${hours(payload.after.myConsumed)}` : ''}`
                : mode === 'resolve'
                  ? `#${row.id} · ${t('resolveTitle')} · ${(payload.after && payload.after.resolution) || resolution}`
                  : `#${row.id} · ${t('commentTitle')}`,
            verified,
          })
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
          setPhase('error')
        }
      }

      const planLines = () => {
        if (plan === null) return []
        if (mode === 'finish') {
          const p = plan.plan || {}
          const lines = [
            `#${p.id} ${p.name || ''}`,
            `${t('consumed')} ${hours(p.consumedBefore)} → ${hours(p.consumedAfter)}`,
          ]
          if (p.multi) lines.push(t('multiOnlyMine'))
          if (p.note) lines.push(`${t('finishNote')}：${p.note}`)
          return lines
        }
        if (mode === 'resolve') {
          const p = plan.plan || {}
          const lines = [
            `#${p.id} ${p.title || ''}`,
            `${t('status')} ${p.from || '—'} → ${p.to || 'resolved'}（${p.resolutionText || p.resolution}）`,
          ]
          if (p.resolvedBuild) lines.push(`${t('buildLabel')} ${p.resolvedBuild}`)
          if (p.duplicateBug) lines.push(`${t('duplicateLabel')} #${p.duplicateBug}`)
          if (p.comment) lines.push(`${t('commentText')}：${p.comment}`)
          return lines
        }
        const p = plan.plan || {}
        return [`#${p.id}`, `${t('commentText')}：${p.text || ''}`]
      }

      const resultLines = () => {
        if (result === null) return []
        const after = result.after
        const lines = []
        if (mode === 'finish' && after) {
          lines.push(`${t('myPart')} ${after.myStatus || '—'} · ${t('consumed')} ${hours(after.myConsumed)}`)
          lines.push(`${t('status')} ${after.status || '—'}`)
        }
        if (mode === 'comment') {
          const recent = Array.isArray(result.recent) ? result.recent[0] : null
          if (recent) lines.push(`${recent.date} ${recent.actor} ${recent.label}：${recent.comment || ''}`)
        }
        if (mode === 'resolve' && after) {
          lines.push(`${t('status')} ${after.status || '—'} · ${t('resolutionLabel')} ${after.resolution || '—'}`)
          if (after.resolvedBy) lines.push(`${after.resolvedBy} · ${after.resolvedDate || ''}`)
        }
        lines.push(result.verified === true ? t('verifiedNote') : t('unverifiedNote'))
        return lines
      }

      const buttons =
        mode === null
          ? h(
              'div',
              { className: 'ztp-ops-buttons' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'ztp-btn ztp-btn-primary',
                  onClick: kickoff,
                  title: `${t('kickoffHint')} · ${targetHint}`,
                },
                h(Icon, { name: 'play', size: 13 }),
                t('kickoff'),
              ),
              type === 'task'
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'ztp-btn',
                      onClick: () => open('finish'),
                      disabled: closed,
                      title:
                        myDone
                          ? t('myDoneTip')
                          : closed
                            ? `${t('status')} ${statusLabel(t, 'task', detail.status)}`
                            : undefined,
                    },
                    h(Icon, { name: 'checkBox', size: 13 }),
                    t('finishTitle'),
                  )
                : null,
              type === 'bug'
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'ztp-btn',
                      onClick: () => open('resolve'),
                      disabled: resolveBlocked,
                      title: resolveBlocked ? t('resolveOnlyActive') : undefined,
                    },
                    h(Icon, { name: 'bug', size: 13 }),
                    t('resolve'),
                  )
                : null,
              h(
                'button',
                { type: 'button', className: 'ztp-btn', onClick: () => open('comment') },
                h(Icon, { name: 'plus', size: 13 }),
                t('commentTitle'),
              ),
              Array.isArray(extra) && extra.length > 0
                ? h('span', { className: 'ztp-ops-spacer' }, extra)
                : null,
            )
          : null

      const form =
        mode === null
          ? null
          : h(
              'div',
              { className: 'ztp-form' },
              h(
                'h3',
                { className: 'ztp-form-title' },
                mode === 'finish' ? t('finishTitle') : mode === 'resolve' ? t('resolveTitle') : t('commentTitle'),
              ),
              mode === 'finish'
                ? h(
                    'label',
                    { className: 'ztp-field-block' },
                    h('span', { className: 'ztp-field-label' }, t('finishHours')),
                    h('input', {
                      type: 'number',
                      min: 0,
                      step: 0.5,
                      value: hoursInput,
                      disabled: phase === 'busy' || phase === 'plan',
                      onChange: (event) => setHoursInput(event.target.value),
                    }),
                  )
                : null,
              mode === 'resolve'
                ? h(
                    'label',
                    { className: 'ztp-field-block' },
                    h('span', { className: 'ztp-field-label' }, t('resolutionLabel')),
                    resolveOptions === null
                      ? h('span', { className: 'ztp-note', role: 'status' }, t('resolveFormLoading'))
                      : h(
                          'select',
                          {
                            value: resolution,
                            disabled: phase === 'busy' || phase === 'plan',
                            onChange: (event) => setResolution(event.target.value),
                          },
                          resolveOptions.resolutions.map((item) =>
                            h('option', { key: item.value, value: item.value }, item.text || item.value),
                          ),
                        ),
                  )
                : null,
              mode === 'resolve' && resolveOptions !== null && resolveOptions.builds.length > 0
                ? h(
                    'label',
                    { className: 'ztp-field-block' },
                    h('span', { className: 'ztp-field-label' }, t('buildLabel')),
                    h(
                      'select',
                      {
                        value: resolvedBuild,
                        disabled: phase === 'busy' || phase === 'plan',
                        onChange: (event) => setResolvedBuild(event.target.value),
                      },
                      [h('option', { key: '', value: '' }, t('buildNone'))].concat(
                        resolveOptions.builds.map((item) =>
                          h('option', { key: item.value, value: item.value }, item.text || item.value),
                        ),
                      ),
                    ),
                  )
                : null,
              mode === 'resolve' && resolution === 'duplicate'
                ? h(
                    'label',
                    { className: 'ztp-field-block' },
                    h('span', { className: 'ztp-field-label' }, t('duplicateLabel')),
                    h('input', {
                      type: 'text',
                      value: duplicateBug,
                      placeholder: '例如 1717',
                      disabled: phase === 'busy' || phase === 'plan',
                      onChange: (event) => setDuplicateBug(event.target.value),
                    }),
                  )
                : null,
              mode === 'comment'
                ? h(
                    'label',
                    { className: 'ztp-field-block' },
                    h('span', { className: 'ztp-field-label' }, t('commentText')),
                    h('textarea', {
                      rows: 3,
                      value: text,
                      disabled: phase === 'busy' || phase === 'plan',
                      onChange: (event) => setText(event.target.value),
                    }),
                  )
                : h(
                    'label',
                    { className: 'ztp-field-block' },
                    h('span', { className: 'ztp-field-label' }, t('finishNote')),
                    h('textarea', {
                      rows: 2,
                      value: note,
                      disabled: phase === 'busy' || phase === 'plan',
                      onChange: (event) => setNote(event.target.value),
                    }),
                  ),
              phase === 'plan'
                ? h(
                    'div',
                    { className: 'ztp-plan', role: 'status' },
                    h('strong', null, t('planTitle')),
                    planLines().map((line, index) => h('p', { key: index, className: 'ztp-plan-line' }, line)),
                  )
                : null,
              phase === 'done'
                ? h(
                    'div',
                    {
                      className:
                        result !== null && result.verified === true
                          ? 'ztp-plan ztp-plan-done'
                          : 'ztp-plan ztp-plan-warn',
                      role: 'status',
                    },
                    h('strong', null, result !== null && result.verified === true ? t('doneTitle') : t('pendingConfirm')),
                    resultLines().map((line, index) => h('p', { key: index, className: 'ztp-plan-line' }, line)),
                  )
                : null,
              error.length > 0
                ? h('p', { className: 'ztp-form-error', role: 'alert' }, `${t('writeFailed')}：${error}`)
                : null,
              phase === 'busy'
                ? h('p', { className: 'ztp-note', role: 'status' }, t('submitting'))
                : h(
                    'div',
                    { className: 'ztp-form-actions' },
                    phase === 'done'
                      ? null
                      : phase === 'plan'
                        ? [
                            h('button', { key: 'cancel', type: 'button', className: 'ztp-btn', onClick: reset }, t('cancel')),
                            h(
                              'button',
                              {
                                key: 'confirm',
                                type: 'button',
                                className: 'ztp-btn ztp-btn-confirm',
                                onClick: () => void submit(false),
                              },
                              t('confirmSubmit'),
                            ),
                          ]
                        : [
                            h(
                              'button',
                              {
                                key: 'preview',
                                type: 'button',
                                className: 'ztp-btn ztp-btn-primary',
                                onClick: () => void submit(true),
                              },
                              t('preview'),
                            ),
                            h(
                              'button',
                              { key: 'cancel', type: 'button', className: 'ztp-btn ztp-btn-quiet', onClick: reset },
                              t('cancel'),
                            ),
                          ],
                  ),
              mode !== null && phase !== 'plan' && phase !== 'done'
                ? h('p', { className: 'ztp-note' }, t('planHint'))
                : null,
            )

      return h(
        'section',
        { className: 'ztp-block ztp-ops' },
        h('div', { className: 'ztp-ops-head' }, h('h3', null, t('ops'))),
        buttons,
        mode === null
          ? h('p', { className: 'ztp-note' }, targetHint)
          : null,
        h('div', { 'aria-live': 'polite' }, form),
        mode === null || !Array.isArray(extra) || extra.length === 0
          ? null
          : h('div', { className: 'ztp-ops-extra' }, extra),
        notice.length > 0 ? h('p', { className: 'ztp-note', role: 'status' }, notice) : null,
      )
    }

    function DetailBody({ t, state, type, row, openDraft, targetWorkspace, onRefresh }) {
      const [copied, setCopied] = React.useState(false)
      React.useEffect(() => {
        if (!copied) return undefined
        const timer = setTimeout(() => setCopied(false), 1600)
        return () => clearTimeout(timer)
      }, [copied])
      if (state.status === 'loading') {
        return h('p', { className: 'ztp-note', role: 'status' }, t('detailLoading'))
      }
      if (state.status === 'error') {
        return h(
          'p',
          { className: 'ztp-note ztp-error', role: 'alert' },
          `${t('detailFailed')}：${state.error}`,
        )
      }
      const detail = state.data
      const description = detail.description || ''
      const my = detail.my !== null && detail.my !== undefined ? detail.my : null
      // 只列出有值的字段，空值直接不占位，避免出现一片「—」
      const metaPairs =
        type === 'bug'
          ? [
              [t('status'), statusLabel(t, 'bug', detail.status)],
              [t('severity'), detail.severity ? `S${detail.severity}` : ''],
              [t('pri'), detail.pri ? `P${detail.pri}` : ''],
              [t('product'), detail.product || ''],
              [t('openedBy'), [detail.openedBy, detail.openedDate].filter(Boolean).join(' · ')],
              [t('deadline'), detail.deadline || ''],
            ]
          : [
              [t('status'), statusLabel(t, 'task', detail.status)],
              [t('pri'), detail.pri ? `P${detail.pri}` : ''],
              [t('deadline'), detail.deadline || ''],
              [t('assignee'), detail.assignee || ''],
              [t('project'), [detail.project, detail.execution].filter(Boolean).join(' / ')],
            ]
      const meta = metaPairs.filter(([, value]) => String(value === null || value === undefined ? '' : value).length > 0)

      const overrun = detail.estimate > 0 && detail.consumed > detail.estimate
      const ratio = detail.estimate > 0 ? Math.round((detail.consumed / detail.estimate) * 100) : 0
      const barWidth = Math.min(100, ratio)

      return h(
        'div',
        { className: 'ztp-detail' },
        h(
          'div',
          { className: 'ztp-kvs' },
          meta.map(([label, value]) =>
            h(
              'span',
              { className: 'ztp-kv', key: label },
              h('span', { className: 'ztp-k' }, label),
              h('span', { className: 'ztp-v' }, value),
            ),
          ),
        ),
        type === 'task' && detail.estimate > 0
          ? h(
              'div',
              { className: 'ztp-hours-card' },
              h(
                'div',
                { className: 'ztp-hours-line' },
                my === null
                  ? null
                  : h(
                      'span',
                      { className: 'ztp-hours-group' },
                      h('span', { className: 'ztp-tag' }, t('myPart')),
                      h('span', { className: 'ztp-num' }, `${t('left')} ${hours(my.left)}`),
                      h('span', { className: 'ztp-num' }, `${t('consumed')} ${hours(my.consumed)}`),
                    ),
                h(
                  'span',
                  { className: 'ztp-hours-group' },
                  h('span', { className: 'ztp-tag' }, t('totalLabel')),
                  h('span', { className: 'ztp-num' }, `${t('estimate')} ${hours(detail.estimate)}`),
                  h('span', { className: 'ztp-num' }, `${t('consumed')} ${hours(detail.consumed)}`),
                  h('span', { className: 'ztp-num' }, `${t('left')} ${hours(detail.left)}`),
                ),
                h(
                  'span',
                  { className: overrun ? 'ztp-hours-percent ztp-overrun' : 'ztp-hours-percent' },
                  overrun ? `${t('overrun')} ${hours(detail.consumed - detail.estimate)}` : `${ratio}%`,
                ),
              ),
              h(
                'div',
                {
                  className: 'ztp-bar',
                  role: 'progressbar',
                  'aria-valuemin': 0,
                  'aria-valuemax': 100,
                  'aria-valuenow': barWidth,
                  'aria-label': `${t('consumed')} ${hours(detail.consumed)} / ${t('estimate')} ${hours(detail.estimate)}`,
                },
                h('span', { 'data-overrun': overrun ? 'true' : 'false', style: { width: `${barWidth}%` } }),
              ),
            )
          : null,
        h(
          'section',
          { className: 'ztp-block' },
          h('h3', null, t('description')),
          description
            ? h('pre', { className: 'ztp-desc', tabIndex: 0 }, description)
            : h('p', { className: 'ztp-note' }, t('noDescription')),
        ),
        type === 'task' && Array.isArray(detail.team) && detail.team.length > 1
          ? h(
              'section',
              { className: 'ztp-block' },
              h('h3', null, t('team')),
              h(
                'div',
                { className: 'ztp-team-table' },
                h(
                  'div',
                  { className: 'ztp-team-row ztp-team-head' },
                  h('span', null, t('member')),
                  h('span', { className: 'ztp-num' }, t('estimate')),
                  h('span', { className: 'ztp-num' }, t('consumed')),
                  h('span', { className: 'ztp-num' }, t('left')),
                ),
                detail.team.map((member, index) =>
                  h(
                    'div',
                    { className: 'ztp-team-row', key: index },
                    h(
                      'span',
                      { className: 'ztp-team-name' },
                      member.name || '—',
                      member.mine === true ? h('span', { className: 'ztp-tag' }, t('meTag')) : null,
                    ),
                    h('span', { className: 'ztp-num' }, hours(member.estimate)),
                    h('span', { className: 'ztp-num' }, hours(member.consumed)),
                    h('span', { className: 'ztp-num' }, hours(member.left)),
                  ),
                ),
              ),
            )
          : null,
        Array.isArray(detail.actions) && detail.actions.length > 0
          ? h(
              'section',
              { className: 'ztp-block' },
              h('h3', null, t('actions')),
              h(
                'ul',
                { className: 'ztp-actions' },
                detail.actions.map((action, index) =>
                  h(
                    'li',
                    { key: index },
                    h('span', { className: 'ztp-act-date' }, String(action.date || '').slice(5, 16)),
                    h('span', { className: 'ztp-act-actor' }, action.actor || '—'),
                    h('span', { className: 'ztp-tag' }, action.label || ''),
                    action.comment ? h('span', { className: 'ztp-act-comment' }, action.comment) : null,
                  ),
                ),
              ),
            )
          : null,
        h(WriteOps, {
          t,
          type,
          row,
          detail,
          openDraft,
          targetWorkspace,
          onDone: (notice) => {
            if (typeof onRefresh === 'function') onRefresh(notice)
          },
          extra: [
            h(
              'a',
              {
                key: 'open',
                className: 'ztp-btn ztp-btn-quiet',
                href: detail.url || row.url,
                target: '_blank',
                rel: 'noreferrer noopener',
              },
              h(Icon, { name: 'external', size: 13 }),
              t('openInZentao'),
            ),
            h(
              'button',
              {
                key: 'copy',
                type: 'button',
                className: 'ztp-btn ztp-btn-quiet',
                onClick: () => {
                  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard
                  if (clipboard === undefined) {
                    setCopied(false)
                    return
                  }
                  clipboard.writeText(String(row.id)).then(
                    () => setCopied(true),
                    () => setCopied(false),
                  )
                },
              },
              copied ? t('copied') : t('copyId'),
            ),
          ],
        }),
      )
    }

    function Row({ t, type, row, open, detailState, onToggle, openDraft, targetWorkspace, onRefresh, isNew }) {
      const label = statusLabel(t, type, row.status)
      const tone = statusTone(row.status)
      const due = dayLabel(t, row.deadline)
      const title = type === 'bug' ? row.title : row.name
      const context =
        type === 'bug'
          ? [row.product, row.assignee ? `${t('assignee')} ${row.assignee}` : ''].filter(Boolean).join(' · ')
          : [row.project, row.execution].filter(Boolean).join(' / ')
      const extra = type === 'task' && row.members && row.members.length > 0 ? `${t('members')} ${row.members.join('、')}` : ''

      return h(
        'article',
        {
          className: 'ztp-row',
          'data-open': open ? 'true' : 'false',
          'data-tone': tone,
          role: 'listitem',
        },
        h(
          'button',
          {
            type: 'button',
            className: 'ztp-row-head',
            onClick: onToggle,
            'aria-expanded': open ? 'true' : 'false',
          },
          h(
            'span',
            { className: 'ztp-row-main' },
            h('span', { className: 'ztp-row-name' }, title),
            h(
              'span',
              { className: 'ztp-row-meta' },
              h('span', { className: 'ztp-status', 'data-tone': tone }, h('i', { className: 'ztp-dot' }), label),
              isNew ? h('span', { className: 'ztp-new' }, t('newBadge')) : null,
              h('span', { className: 'ztp-id' }, `#${row.id}`),
              context ? h('span', null, context) : null,
              extra ? h('span', null, extra) : null,
            ),
          ),
          h(
            'span',
            { className: 'ztp-row-side' },
            type === 'bug'
              ? h(Badge, {
                  tone: severityTone(row.severity),
                  text: row.severity ? `S${row.severity}` : '—',
                  title: `${t('severity')} ${row.severity || '—'}`,
                })
              : null,
            h(Badge, {
              tone: priTone(row.pri),
              text: row.pri ? `P${row.pri}` : '—',
              title: `${t('pri')} ${row.pri || '—'}`,
            }),
            type === 'task' ? h('span', { className: 'ztp-hours' }, `${t('left')} ${hours(row.left)}`) : null,
            due
              ? h('span', { className: 'ztp-due', 'data-overdue': row.overdue ? 'true' : 'false' }, due)
              : null,
            h('span', { className: 'ztp-chevron', 'data-open': open ? 'true' : 'false' }, h(Icon, { name: 'chevron', size: 14 })),
          ),
        ),
        open
          ? h(DetailBody, { t, state: detailState, type, row, openDraft, targetWorkspace, onRefresh })
          : null,
      )
    }

    /* ---------------------------- 主面板 ---------------------------- */

    /** 设置页：禅道地址、账号密码、开工工作区映射。 */
    function SettingsTab({ t, settings, spaces, reload, onSaved }) {
      const [draft, setDraft] = React.useState(null)
      const [phase, setPhase] = React.useState('idle')
      const [message, setMessage] = React.useState('')
      const [error, setError] = React.useState('')
      /** 正在拖的行 / 当前悬停到的行（用于插入位置高亮） */
      const [dragAt, setDragAt] = React.useState(null)
      const [overAt, setOverAt] = React.useState(null)

      React.useEffect(() => {
        if (settings === null) return
        setDragAt(null)
        setOverAt(null)
        setDraft({
          baseUrl: settings.baseUrl || '',
          account: settings.account || '',
          password: '',
          defaultWorkspace: settings.defaultWorkspace || '',
          workspaces: (settings.workspaces || []).map((row) => ({
            _k: rowKey(),
            keywords: (row.keywords || []).join('，'),
            folder: row.folder || '',
          })),
        })
      }, [settings])

      if (settings === null || draft === null) {
        return h(
          'div',
          { className: 'ztp-settings' },
          h('p', { className: 'ztp-note', role: 'status' }, t('setLoading')),
          h(
            'button',
            { type: 'button', className: 'ztp-btn', onClick: () => void reload() },
            h(Icon, { name: 'refresh', size: 13 }),
            t('setReload'),
          ),
        )
      }

      const patch = (changes) => setDraft((current) => ({ ...current, ...changes }))
      const patchRow = (index, changes) =>
        setDraft((current) => ({
          ...current,
          workspaces: current.workspaces.map((row, at) => (at === index ? { ...row, ...changes } : row)),
        }))
      const addRow = () =>
        setDraft((current) => ({
          ...current,
          workspaces: [...current.workspaces, { _k: rowKey(), keywords: '', folder: '' }],
        }))
      const removeRow = (index) =>
        setDraft((current) => ({ ...current, workspaces: current.workspaces.filter((_, at) => at !== index) }))
      /** 把第 from 行搬到第 to 行：映射按顺序先中先得，顺序本身就是优先级。 */
      const moveRow = (from, to) =>
        setDraft((current) => {
          const next = reorderRows(current.workspaces, from, to)
          return next === current.workspaces ? current : { ...current, workspaces: next }
        })
      const endDrag = () => {
        setDragAt(null)
        setOverAt(null)
      }

      const save = async () => {
        setError('')
        setMessage('')
        const workspaces = draft.workspaces
          .map((row) => ({
            keywords: String(row.keywords || '')
              .split(/[,，]/)
              .map((keyword) => keyword.trim())
              .filter((keyword) => keyword.length > 0),
            folder: String(row.folder || '').trim(),
          }))
          .filter((row) => row.keywords.length > 0 || row.folder.length > 0)
        const invalid = workspaces.find((row) => row.keywords.length === 0 || row.folder.length === 0)
        if (invalid !== undefined) {
          setError(t('needFolder'))
          return
        }
        setPhase('saving')
        try {
          const body = {
            baseUrl: draft.baseUrl,
            account: draft.account,
            defaultWorkspace: draft.defaultWorkspace,
            workspaces,
          }
          if (draft.password.length > 0) body.password = draft.password
          const response = await fetch(`${API}/settings`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
          const text = await response.text()
          let payload = null
          try {
            payload = JSON.parse(text)
          } catch {
            payload = null
          }
          if (!response.ok || payload === null || payload.ok !== true) {
            throw new Error(payload !== null && payload.error ? payload.error : describeBadResponse(response, text))
          }
          setMessage(t('setSaved'))
          await reload()
          if (typeof onSaved === 'function') onSaved(payload)
        } catch (failure) {
          setError(`${t('setSaveFailed')}：${failure instanceof Error ? failure.message : String(failure)}`)
        } finally {
          setPhase('idle')
        }
      }

      const clearPassword = async () => {
        setError('')
        setMessage('')
        setPhase('saving')
        try {
          const response = await fetch(`${API}/settings`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ clearPassword: true }),
          })
          const text = await response.text()
          let payload = null
          try {
            payload = JSON.parse(text)
          } catch {
            payload = null
          }
          if (!response.ok || payload === null || payload.ok !== true) {
            throw new Error(payload !== null && payload.error ? payload.error : describeBadResponse(response, text))
          }
          patch({ password: '' })
          setMessage(t('setSaved'))
          await reload()
          if (typeof onSaved === 'function') onSaved(payload)
        } catch (failure) {
          setError(`${t('setSaveFailed')}：${failure instanceof Error ? failure.message : String(failure)}`)
        } finally {
          setPhase('idle')
        }
      }

      const restoreMapping = () => {
        const defaults = settings.defaults && Array.isArray(settings.defaults.workspaces) ? settings.defaults.workspaces : []
        patch({
          defaultWorkspace: (settings.defaults && settings.defaults.defaultWorkspace) || '',
          workspaces: defaults.map((row) => ({
            _k: rowKey(),
            keywords: (row.keywords || []).join('，'),
            folder: row.folder || '',
          })),
        })
      }

      const passwordHint =
        settings.password.inCredentials === true
          ? t('setPasswordStoredCred')
          : settings.password.inSettingsFile === true
            ? t('setPasswordStoredFile')
            : t('setPasswordKeep')

      return h(
        'div',
        { className: 'ztp-settings' },
        h(
          'section',
          { className: 'ztp-set-block' },
          h('h3', null, t('setConn')),
          h(
            'div',
            { className: 'ztp-set-grid' },
            h(
              'label',
              { className: 'ztp-field-block' },
              h('span', { className: 'ztp-field-label' }, t('setBaseUrl')),
              h('input', {
                type: 'url',
                value: draft.baseUrl,
                placeholder: settings.defaults.baseUrl,
                onChange: (event) => patch({ baseUrl: event.target.value }),
              }),
            ),
            h(
              'label',
              { className: 'ztp-field-block' },
              h('span', { className: 'ztp-field-label' }, t('setAccount')),
              h('input', {
                type: 'text',
                value: draft.account,
                autoComplete: 'off',
                onChange: (event) => patch({ account: event.target.value }),
              }),
            ),
            h(
              'label',
              { className: 'ztp-field-block' },
              h('span', { className: 'ztp-field-label' }, t('setPassword')),
              h('input', {
                type: 'password',
                value: draft.password,
                autoComplete: 'new-password',
                placeholder: passwordHint,
                onChange: (event) => patch({ password: event.target.value }),
              }),
            ),
          ),
          h(
            'div',
            { className: 'ztp-set-actions' },
            h(
              'button',
              { type: 'button', className: 'ztp-btn ztp-btn-primary', onClick: () => void save(), disabled: phase === 'saving' },
              phase === 'saving' ? t('submitting') : t('setSave'),
            ),
            h(
              'button',
              { type: 'button', className: 'ztp-btn', onClick: () => void reload(), disabled: phase === 'saving' },
              h(Icon, { name: 'refresh', size: 13 }),
              t('setReload'),
            ),
            settings.password.inCredentials === true || settings.password.inSettingsFile === true
              ? h(
                  'button',
                  { type: 'button', className: 'ztp-btn ztp-btn-quiet', onClick: () => void clearPassword() },
                  t('setClearPassword'),
                )
              : null,
          ),
          h(
            'p',
            { className: 'ztp-note' },
            `${t('setEffective')}：${settings.effective.baseUrl} · ${settings.effective.account || '—'}${
              settings.effective.realname ? `（${settings.effective.realname}）` : ''
            } · ${t('setPassword')} ${settings.password.source}`,
          ),
          message ? h('p', { className: 'ztp-note ztp-ok', role: 'status' }, message) : null,
          error ? h('p', { className: 'ztp-form-error', role: 'alert' }, error) : null,
        ),
        h(
          'section',
          { className: 'ztp-set-block' },
          h('h3', null, t('setMapping')),
          h('p', { className: 'ztp-note' }, t('setMappingHint')),
          h('p', { className: 'ztp-note' }, `${t('setWorkspaceCount')} ${spaces.length}`),
          h(
            'datalist',
            { id: 'ztp-workspace-options' },
            spaces.map((space) => h('option', { key: space.folder, value: space.folder })),
          ),
          h(
            'label',
            { className: 'ztp-field-block' },
            h('span', { className: 'ztp-field-label' }, t('setDefaultWs')),
            h('input', {
              type: 'text',
              value: draft.defaultWorkspace,
              placeholder: t('setDefaultWsPlaceholder'),
              list: 'ztp-workspace-options',
              onChange: (event) => patch({ defaultWorkspace: event.target.value }),
            }),
          ),
          h(
            'div',
            {
              className: 'ztp-map-list',
              // 行间 6px 间隙也要能接住 drop，否则拖到缝里松手什么都不发生
              onDragOver: (event) => {
                if (dragAt === null) return
                event.preventDefault()
                if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
              },
              onDrop: (event) => {
                if (dragAt === null) return
                event.preventDefault()
                if (overAt !== null) moveRow(dragAt, overAt)
                endDrag()
              },
            },
            draft.workspaces.length === 0
              ? h('p', { className: 'ztp-note' }, t('setMappingEmpty'))
              : draft.workspaces.map((row, index) => {
                  // 向上拖画上边线、向下拖画下边线：和 moveRow 的落点一致
                  const direction =
                    dragAt === null || overAt !== index || dragAt === index ? undefined : dragAt < index ? 'after' : 'before'
                  return h(
                    'div',
                    {
                      className: 'ztp-map-row',
                      key: row._k,
                      'data-drag': dragAt === index ? 'true' : undefined,
                      'data-over': overAt === index && dragAt !== null && dragAt !== index ? 'true' : undefined,
                      'data-dir': direction,
                      onDragOver: (event) => {
                        if (dragAt === null) return
                        event.preventDefault()
                        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
                        if (overAt !== index) setOverAt(index)
                      },
                      onDrop: (event) => {
                        if (dragAt === null) return
                        event.preventDefault()
                        event.stopPropagation()
                        moveRow(dragAt, index)
                        endDrag()
                      },
                    },
                    h(
                      'span',
                      {
                        className: 'ztp-map-grip',
                        role: 'button',
                        tabIndex: 0,
                        draggable: true,
                        title: t('setReorder'),
                        'aria-label': `${t('setReorder')} ${index + 1}`,
                        onDragStart: (event) => {
                          setDragAt(index)
                          if (event.dataTransfer) {
                            event.dataTransfer.effectAllowed = 'move'
                            try {
                              event.dataTransfer.setData('text/plain', String(index))
                            } catch {
                              /* 个别环境里 dataTransfer 只读，拖拽本身仍可用 */
                            }
                          }
                        },
                        onDragEnd: endDrag,
                        // 键盘也能调顺序：聚焦把手后按 ↑ / ↓
                        onKeyDown: (event) => {
                          if (event.key === 'ArrowUp') {
                            event.preventDefault()
                            moveRow(index, index - 1)
                          } else if (event.key === 'ArrowDown') {
                            event.preventDefault()
                            moveRow(index, index + 1)
                          } else if (event.key === ' ' || event.key === 'Enter') {
                            // 这个把手没有「激活」动作，别让空格把设置页滚走
                            event.preventDefault()
                          }
                        },
                      },
                      '⠿',
                    ),
                    h('span', { className: 'ztp-map-index', 'aria-hidden': 'true' }, String(index + 1)),
                    h('input', {
                      type: 'text',
                      value: row.keywords,
                      placeholder: t('setKeywords'),
                      'aria-label': `${t('setKeywords')} ${index + 1}`,
                      onChange: (event) => patchRow(index, { keywords: event.target.value }),
                    }),
                    h('span', { className: 'ztp-map-arrow', 'aria-hidden': 'true' }, '→'),
                    h('input', {
                      type: 'text',
                      value: row.folder,
                      placeholder: t('setFolder'),
                      'aria-label': `${t('setFolder')} ${index + 1}`,
                      list: 'ztp-workspace-options',
                      onChange: (event) => patchRow(index, { folder: event.target.value }),
                    }),
                    row.folder.length > 0 && !spaces.some((space) => space.folder === row.folder)
                      ? h('span', { className: 'ztp-map-missing', title: t('setNotFoundHint') }, t('setNotFound'))
                      : null,
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'ztp-btn ztp-btn-quiet',
                        onClick: () => removeRow(index),
                        title: t('setRemove'),
                      },
                      '×',
                    ),
                  )
                }),
          ),
          h(
            'div',
            { className: 'ztp-set-actions' },
            h('button', { type: 'button', className: 'ztp-btn', onClick: addRow }, h(Icon, { name: 'plus', size: 13 }), t('setAddRow')),
            h('button', { type: 'button', className: 'ztp-btn ztp-btn-quiet', onClick: restoreMapping }, t('setRestoreDefault')),
          ),
        ),
        h(
          'p',
          { className: 'ztp-note' },
          `${t('setFile')}：${settings.file}`,
        ),
        h('p', { className: 'ztp-note' }, t('setEnvHint')),
      )
    }

    function ZentaoPage({ t, openDraft, targetWorkspace, setWorkspaceMapping, setWorkspaceList }) {
      const [state, setState] = React.useState({ status: 'loading' })
      const [tab, setTab] = React.useState('task')
      const [query, setQuery] = React.useState('')
      const [status, setStatus] = React.useState('all')
      const [sort, setSort] = React.useState('pri')
      const [openId, setOpenId] = React.useState(null)
      const [details, setDetails] = React.useState({})
      const [refreshing, setRefreshing] = React.useState(false)
      /** 最近一次写回的结论：放在页级，行消失了也能看到。 */
      const [writeNotice, setWriteNotice] = React.useState(null)
      /** 还没看过的单号：id -> true */
      const [fresh, setFresh] = React.useState({})
      /** 设置页数据（也用于开工的工作区映射）。 */
      const [settings, setSettings] = React.useState(null)
      /** 宿主的真实工作区清单（设置页下拉、开工解析都用它）。 */
      const [spaces, setSpaces] = React.useState([])
      const revision = React.useRef(0)

      // 用 ref 拿映射注入，避免因 face 对象重建导致 effect 反复触发
      const mappingRef = React.useRef(setWorkspaceMapping)
      mappingRef.current = setWorkspaceMapping
      const spacesRef = React.useRef(setWorkspaceList)
      spacesRef.current = setWorkspaceList

      const loadSpaces = React.useCallback(async () => {
        try {
          const data = await readJson(`${API}/workspaces`)
          const list = Array.isArray(data.workspaces) ? data.workspaces : []
          setSpaces(list)
          if (typeof spacesRef.current === 'function') spacesRef.current(list)
          return list
        } catch {
          setSpaces([])
          return []
        }
      }, [])

      const loadSettings = React.useCallback(async () => {
        try {
          const data = await readJson(`${API}/settings`)
          setSettings(data)
          if (typeof mappingRef.current === 'function') mappingRef.current(data.workspaces, data.defaultWorkspace)
          return data
        } catch {
          return null
        }
      }, [])

      React.useEffect(() => {
        void loadSettings()
        void loadSpaces()
      }, [loadSettings, loadSpaces])

      const load = React.useCallback(async (force) => {
        const mine = ++revision.current
        setRefreshing(true)
        try {
          const data = await readJson(`${API}/worklist${force ? '?refresh=1' : ''}`)
          if (revision.current !== mine) return
          setState({ status: 'ready', data })
          // 新指派：第一次跑只建基线，不把存量全标成「新」
          const seen = readSeen()
          const taskIds = data.tasks.map((row) => String(row.id))
          const bugIds = data.bugs.map((row) => String(row.id))
          const next = {}
          if (seen === null) {
            writeSeen(taskIds, bugIds)
          } else {
            const knownTasks = new Set(seen.tasks)
            const knownBugs = new Set(seen.bugs)
            for (const id of taskIds) if (!knownTasks.has(id)) next[`task:${id}`] = true
            for (const id of bugIds) if (!knownBugs.has(id)) next[`bug:${id}`] = true
          }
          setFresh((current) => {
            const alive = new Set([
              ...taskIds.map((id) => `task:${id}`),
              ...bugIds.map((id) => `bug:${id}`),
            ])
            const merged = {}
            // 已经在列表里消失的单子不再算「新」
            for (const key of Object.keys(current)) if (current[key] === true && alive.has(key)) merged[key] = true
            for (const key of Object.keys(next)) merged[key] = true
            return merged
          })
        } catch (error) {
          if (revision.current !== mine) return
          const message = error instanceof Error ? error.message : String(error)
          const code = error instanceof Error && typeof error.code === 'string' ? error.code : ''
          // 刷新失败时保留上一份数据，只在顶部提示，不把整页清空
          setState((current) =>
            current.status === 'ready'
              ? { status: 'ready', data: current.data, error: message }
              : { status: 'error', error: message, code },
          )
        } finally {
          if (revision.current === mine) setRefreshing(false)
        }
      }, [])

      React.useEffect(() => {
        void load(false)
        return () => {
          revision.current += 1
        }
      }, [load])

      // 面板开着时每 5 分钟自动刷新；切回页面时也补一次
      React.useEffect(() => {
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
          void load(false)
        }, REFRESH_MS)
        const onVisible = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'visible') void load(false)
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
        return () => {
          clearInterval(timer)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
        }
      }, [load])

      const openDetail = React.useCallback(
        async (type, id, force) => {
          const key = `${type}:${id}`
          if (force !== true && details[key] && details[key].status === 'ready') return
          setDetails((current) => ({ ...current, [key]: { status: 'loading' } }))
          try {
            const data = await readJson(`${API}/detail?type=${type}&id=${encodeURIComponent(id)}`)
            setDetails((current) => ({ ...current, [key]: { status: 'ready', data } }))
          } catch (error) {
            setDetails((current) => ({
              ...current,
              [key]: { status: 'error', error: error instanceof Error ? error.message : String(error) },
            }))
          }
        },
        [details],
      )

      const toggle = React.useCallback(
        (type, id) => {
          const next = openId === id ? null : id
          setOpenId(next)
          if (next !== null) void openDetail(type, id)
        },
        [openId, openDetail],
      )

      /** 写回成功后：重拉列表，并静默刷新这一行的详情（不打断已经显示的提交结果）。 */
      const refreshAfterWrite = React.useCallback(
        (type, id, notice) => {
          const key = `${type}:${id}`
          // 单人任务完成后该行会从列表消失，结论要留在页级横幅上，否则用户只看到「行没了」
          if (notice !== null && notice !== undefined) setWriteNotice(notice)
          void (async () => {
            try {
              const data = await readJson(`${API}/detail?type=${type}&id=${encodeURIComponent(id)}`)
              setDetails((current) => ({ ...current, [key]: { status: 'ready', data } }))
            } catch {
              /* 详情刷新失败不影响列表刷新 */
            }
          })()
          void load(true)
        },
        [load],
      )

      const freshCount = Object.keys(fresh).length
      const markAllRead = () => {
        const data = state.status === 'ready' ? state.data : null
        if (data !== null) {
          writeSeen(
            data.tasks.map((row) => String(row.id)),
            data.bugs.map((row) => String(row.id)),
          )
        }
        setFresh({})
      }

      const data = state.status === 'ready' ? state.data : null
      const rows = data === null ? [] : tab === 'task' ? data.tasks : data.bugs
      const taskStatus = data === null ? { wait: 0, doing: 0, pause: 0 } : data.status.tasks
      const bugStatus = data === null ? { active: 0, resolved: 0 } : data.status.bugs
      const counts = tab === 'task' ? taskStatus : bugStatus
      const needle = query.trim().toLowerCase()

      const visible = sortRows(
        rows.filter((row) => {
          if (status !== 'all' && row.status !== status) return false
          if (needle.length === 0) return true
          const haystack = [row.id, row.name, row.title, row.project, row.execution, row.product, row.assignee, row.openedBy]
            .filter(Boolean)
            .join('\n')
            .toLowerCase()
          return haystack.includes(needle)
        }),
        tab,
        sort,
      )

      const statusOptions =
        tab === 'task'
          ? [
              ['all', t('filterAll'), rows.length],
              ['wait', t('statusWait'), counts.wait || 0],
              ['doing', t('statusDoing'), counts.doing || 0],
              ['pause', t('statusPause'), counts.pause || 0],
            ]
          : [
              ['all', t('filterAll'), rows.length],
              ['active', t('statusActive'), counts.active || 0],
              ['resolved', t('statusResolved'), counts.resolved || 0],
            ]

      const sortOptions =
        tab === 'task'
          ? [
              ['pri', t('sortPri')],
              ['deadline', t('sortDeadline')],
              ['left', t('sortLeft')],
              ['id', t('sortId')],
            ]
          : [
              ['severity', t('sortSeverity')],
              ['pri', t('sortPri')],
              ['deadline', t('sortDeadline')],
              ['id', t('sortId')],
            ]

      const switchTab = (next) => {
        setTab(next)
        setStatus('all')
        setSort(next === 'task' ? 'pri' : 'severity')
        setOpenId(null)
      }

      const header = h(
        'header',
        { className: 'ztp-header' },
        h(
          'div',
          { className: 'ztp-heading' },
          h('h1', null, t('title')),
          h(
            'p',
            { className: 'ztp-sub' },
            data === null
              ? t('loading')
              : `${data.realname}（${data.account}） · ${t('updatedAt')} ${clockText(data.fetchedAt)}`.trim(),
          ),
        ),
        h(
          'div',
          { className: 'ztp-header-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'ztp-btn ztp-btn-quiet',
              onClick: () => {
                setOpenId(null)
                setDetails({})
                void load(true)
              },
              disabled: refreshing,
              title: t('refreshTip'),
            },
            h(Icon, { name: 'refresh', size: 14 }),
            t('refresh'),
          ),
          data === null
            ? null
            : h(
                'a',
                {
                  className: 'ztp-btn',
                  href: data.links[tab === 'task' ? 'tasks' : 'bugs'],
                  target: '_blank',
                  rel: 'noreferrer noopener',
                },
                h(Icon, { name: 'external', size: 14 }),
                t('openInZentao'),
              ),
        ),
      )

      if (state.status === 'loading' && data === null) {
        return h(
          'div',
          { className: 'ztp-root' },
          h('div', { className: 'ztp-shell' }, header, h('p', { className: 'ztp-note', role: 'status' }, t('loading'))),
        )
      }

      // 还没配置账号 / 登录被拒：直接把「设置」表单摆在这里，别只丢一个红错
      const needsSetup =
        state.status === 'error' && data === null && (state.code === 'zentao-not-configured' || state.code === 'zentao-login-failed')
      if (needsSetup) {
        return h(
          'div',
          { className: 'ztp-root' },
          h(
            'div',
            { className: 'ztp-shell' },
            header,
            h(
              'section',
              { className: 'ztp-setup' },
              h('h2', null, state.code === 'zentao-login-failed' ? t('setupTitleRetry') : t('setupTitle')),
              h('p', { className: 'ztp-note' }, t('setupIntro')),
              h('p', { className: 'ztp-form-error', role: 'alert' }, state.error),
              h(SettingsTab, {
                t,
                settings,
                spaces,
                reload: loadSettings,
                onSaved: () => {
                  void load(true)
                },
              }),
            ),
          ),
        )
      }

      if (state.status === 'error' && data === null) {
        return h(
          'div',
          { className: 'ztp-root' },
          h(
            'div',
            { className: 'ztp-shell' },
            header,
            h(
              'div',
              { className: 'ztp-fail', role: 'alert' },
              h('p', { className: 'ztp-fail-title' }, t('loadFailed')),
              h('p', { className: 'ztp-note' }, state.error),
              h('p', { className: 'ztp-note' }, t('failHint')),
              h(
                'button',
                { type: 'button', className: 'ztp-btn', onClick: () => void load(true) },
                h(Icon, { name: 'refresh', size: 14 }),
                t('retry'),
              ),
            ),
          ),
        )
      }

      const stats = data.stats
      const taskHint = `${t('statusWait')} ${taskStatus.wait || 0} · ${t('statusDoing')} ${taskStatus.doing || 0}`
      const severeBugs = data.bugs.filter((row) => Number(row.severity) <= 2 || Number(row.pri) === 1).length
      const banner =
        state.status === 'ready' && state.error
          ? h(
              'div',
              { className: 'ztp-banner', role: 'alert' },
              h(Icon, { name: 'refresh', size: 14 }),
              h('span', { className: 'ztp-banner-text' }, `${t('loadFailed')}：${state.error}`),
              h(
                'button',
                { type: 'button', className: 'ztp-btn ztp-btn-quiet', onClick: () => void load(true) },
                t('retry'),
              ),
            )
          : null
      const freshBanner =
        freshCount > 0
          ? h(
              'div',
              { className: 'ztp-banner ztp-banner-new', role: 'status' },
              h('span', { className: 'ztp-new' }, t('newBadge')),
              h('span', { className: 'ztp-banner-text' }, `${freshCount} ${t('newAssigned')}`),
              h('button', { type: 'button', className: 'ztp-btn ztp-btn-quiet', onClick: markAllRead }, t('markRead')),
            )
          : null
      const writeBanner =
        writeNotice === null
          ? null
          : h(
              'div',
              {
                className: writeNotice.verified === true ? 'ztp-banner ztp-banner-done' : 'ztp-banner',
                role: 'status',
              },
              h(Icon, { name: writeNotice.verified === true ? 'checkBox' : 'refresh', size: 14 }),
              h(
                'span',
                { className: 'ztp-banner-text' },
                [writeNotice.title, writeNotice.detail].filter(Boolean).join(' · '),
              ),
              h(
                'button',
                { type: 'button', className: 'ztp-btn ztp-btn-quiet', onClick: () => setWriteNotice(null) },
                t('noticeClose'),
              ),
            )

      return h(
        'div',
        { className: 'ztp-root' },
          h(
            'div',
            { className: 'ztp-shell' },
          header,
          banner,
          writeBanner,
          freshBanner,
            h(
            'section',
            { className: 'ztp-stats' },
            h(StatCard, { label: t('statTasks'), value: data.tasks.length, hint: taskHint, tone: 'plain' }),
            h(StatCard, {
              label: t('statBugs'),
              value: data.bugs.length,
              hint: `${t('statusActive')} ${bugStatus.active || 0}${bugStatus.resolved ? ` · ${t('statusResolved')} ${bugStatus.resolved}` : ''}`,
              tone: severeBugs > 0 ? 'danger' : 'plain',
            }),
            h(StatCard, { label: t('statLeft'), value: hours(stats.left), hint: `${t('estimate')} ${hours(stats.estimate)}`, tone: 'plain' }),
            h(StatCard, {
              label: t('statOverdue'),
              value: stats.overdue,
              hint: stats.dueToday > 0 ? `${t('todayDue')} ${stats.dueToday}` : '',
              tone: stats.overdue > 0 ? 'danger' : 'plain',
            }),
          ),
          h(
            'div',
            { className: 'ztp-tabs', role: 'group', 'aria-label': t('title') },
            [
              ['task', t('tabTasks'), data.tasks.length],
              ['bug', t('tabBugs'), data.bugs.length],
              ['settings', t('tabSettings'), null],
            ].map(([key, label, count]) =>
              h(
                'button',
                {
                  key,
                  type: 'button',
                  className: 'ztp-tab',
                  'aria-pressed': tab === key ? 'true' : 'false',
                  onClick: () => switchTab(key),
                },
                label,
                count === null ? null : h('span', { className: 'ztp-tab-count' }, String(count)),
              ),
            ),
          ),
          tab === 'settings'
            ? h(SettingsTab, {
                t,
                settings,
                spaces,
                reload: loadSettings,
                onSaved: () => void load(true),
              })
            : [
            h(
            'div',
            { className: 'ztp-toolbar' },
            h(
              'label',
              { className: 'ztp-search' },
              h(Icon, { name: 'search', size: 14 }),
              h('input', {
                type: 'search',
                value: query,
                placeholder: t('search'),
                'aria-label': t('search'),
                onChange: (event) => setQuery(event.target.value),
              }),
            ),
            h(
              'div',
              { className: 'ztp-chips', role: 'group' },
              statusOptions.map(([key, label, count]) =>
                h(
                  'button',
                  {
                    key,
                    type: 'button',
                    className: 'ztp-chip',
                    'aria-pressed': status === key ? 'true' : 'false',
                    onClick: () => setStatus(key),
                  },
                  label,
                  count > 0 ? h('span', { className: 'ztp-chip-count' }, String(count)) : null,
                ),
              ),
            ),
            h(
              'label',
              { className: 'ztp-sort' },
              h('span', null, t('sortBy')),
              h(
                'select',
                { value: sort, onChange: (event) => setSort(event.target.value), 'aria-label': t('sortBy') },
                sortOptions.map(([key, label]) => h('option', { key, value: key }, label)),
              ),
            ),
          ),
          h(
            'div',
            { className: 'ztp-list', role: 'list' },
            visible.length === 0
              ? h(
                  'p',
                  { className: 'ztp-empty' },
                  rows.length === 0 ? (tab === 'task' ? t('emptyTasks') : t('emptyBugs')) : t('emptyFiltered'),
                )
              : visible.map((row) =>
                  h(Row, {
                    key: `${tab}:${row.id}`,
                    t,
                    type: tab,
                    row,
                    open: openId === row.id,
                    detailState: details[`${tab}:${row.id}`] || { status: 'loading' },
                    onToggle: () => toggle(tab, row.id),
                    openDraft,
                    targetWorkspace,
                    onRefresh: (notice) => refreshAfterWrite(tab, row.id, notice),
                    isNew: fresh[`${tab}:${row.id}`] === true,
                  }),
                ),
          ),
            h(
              'footer',
              { className: 'ztp-footer' },
              h('span', { className: 'ztp-note' }, `${t('footerHint')} · ${t('autoRefreshHint')}`),
            ),
          ],
        ),
      )
    }

    /* ---------------------------- 侧栏图标 ---------------------------- */

    function PanelIcon({ size }) {
      const edge = typeof size === 'number' && size > 0 ? size : 18
      return h(Icon, { name: 'checkBox', size: edge })
    }

    /* ---------------------------- 侧栏角标 ---------------------------- */

    function PanelBadge({ wide }) {
      const [counts, setCounts] = React.useState({ total: 0, urgent: 0 })
      React.useEffect(() => {
        let alive = true
        const pull = async () => {
          if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
          try {
            const data = await readJson(`${API}/worklist`)
            if (!alive) return
            setCounts({
              total: data.tasks.length + data.bugs.length,
              urgent: Number(data.stats.overdue || 0) + Number(data.stats.dueToday || 0),
            })
          } catch {
            if (alive) setCounts({ total: 0, urgent: 0 })
          }
        }
        void pull()
        const timer = setInterval(() => {
          void pull()
        }, BADGE_REFRESH_MS)
        const onVisible = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'visible') void pull()
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
        return () => {
          alive = false
          clearInterval(timer)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
        }
      }, [])
      const { total, urgent } = counts
      if (total <= 0) return null
      const urgentNote = urgent > 0 ? `逾期或今天到期 ${urgent} 条` : '无逾期'
      const srText = h('span', { className: 'ztp-sr' }, `${urgentNote}，共 ${total} 条未完成`)
      const dot =
        urgent > 0
          ? h('span', { className: 'ztp-trailing-dot', 'aria-hidden': 'true' })
          : h('span', { className: 'ztp-trailing-dot ztp-trailing-quiet', 'aria-hidden': 'true' })
      // 收起状态只剩几像素，只留圆点
      if (wide !== true) {
        return h('span', { className: 'ztp-trailing-wrap' }, dot, srText)
      }
      return h(
        'span',
        { className: 'ztp-trailing', 'data-urgent': urgent > 0 ? 'true' : 'false', title: `${urgentNote}，共 ${total} 条未完成` },
        dot,
        h('span', { 'aria-hidden': 'true' }, String(total)),
        srText,
      )
    }

    /* ------------------------------ 样式 ------------------------------ */

    const PANEL_CSS = `
.ztp-root {
  --ztp-surface: var(--dsw-alias-bg-layer-1, #fff);
  /* 浅色主题下 bg-layer-1 与 bg-layer-2 都是纯白，软底色必须用交互底色才看得见 */
  --ztp-soft: var(--dsw-alias-interactive-bg-hover, #eff2f6);
  --ztp-ink: var(--dsw-alias-label-primary, #17222f);
  --ztp-muted: var(--dsw-alias-label-secondary, #536174);
  --ztp-line: var(--dsw-alias-border-l1, #dce2ea);
  --ztp-line-strong: var(--dsw-alias-border-l2, #bfc9d6);
  /*
   * 宿主的 brand-primary 在浅/深两套主题里都是中性墨色，直接当强调色会让「进行中」变成黑块，
   * 所以强调色走 link 令牌（彩色且随主题变化），missing 时用可读的蓝做 fallback。
   */
  --ztp-accent: var(--dsw-alias-link, #2f6fd0);
  --ztp-accent-ink: color-mix(in srgb, var(--ztp-accent) 82%, var(--ztp-ink));
  --ztp-accent-soft: color-mix(in srgb, var(--ztp-accent) 12%, transparent);
  --ztp-warn: var(--dsw-alias-state-warn-primary, #b17227);
  --ztp-danger: var(--dsw-alias-state-error-primary, #bc4044);
  --ztp-ok: var(--dsw-alias-state-success-primary, #217a53);
  --ztp-idle: var(--dsw-alias-state-idle-primary, #7d8998);
  /* 状态色只做圆点、左边条、描边；需要当文字时混入前景色，两种主题都够对比 */
  --ztp-danger-ink: color-mix(in srgb, var(--ztp-danger) 82%, var(--ztp-ink));
  --ztp-hover: var(--dsw-alias-interactive-bg-hover, #edf1f7);
  --ztp-track: var(--dsw-alias-border-l1, #dce2ea);
  width: 100%;
  height: 100%;
  overflow: auto;
  color: var(--ztp-ink);
  scrollbar-width: thin;
  container-type: inline-size;
}
.ztp-root *, .ztp-root *::before, .ztp-root *::after { box-sizing: border-box; }
/* 深色主题下 link 令牌缺失时的 fallback 要够亮 */
:where(body[data-ds-dark-theme]) .ztp-root { --ztp-accent: var(--dsw-alias-link, #7aa7f0); }
.ztp-root :is(button, input, select, a):focus-visible { outline: 2px solid var(--ztp-accent); outline-offset: 2px; }
.ztp-shell {
  width: 100%;
  max-width: 1180px;
  margin-inline: auto;
  padding: 26px clamp(14px, 3cqi, 40px) 34px;
  font-size: 13px;
  line-height: 1.55;
}
.ztp-shell h1, .ztp-shell h2, .ztp-shell h3, .ztp-shell p, .ztp-shell ul, .ztp-shell pre { margin: 0; }
/* 注意：这里不能写 color: inherit —— 它的优先级会压掉 .ztp-btn-* 的文字颜色，
   导致实心按钮变成「黑底黑字」。颜色按控件各自给。 */
.ztp-shell :is(button, input, select) { font: inherit; }
.ztp-shell :is(input, select) { color: var(--ztp-ink); }
.ztp-shell button { cursor: pointer; }
.ztp-shell button:disabled { cursor: default; opacity: .55; }
.ztp-shell a { color: inherit; text-decoration: none; }

.ztp-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
.ztp-heading { min-width: 0; }
.ztp-heading h1 { font-size: 24px; line-height: 1.25; font-weight: 650; letter-spacing: -0.01em; }
.ztp-sub { margin-top: 3px; font-size: 11.5px; color: var(--ztp-muted); overflow-wrap: anywhere; }
.ztp-header-actions { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }

.ztp-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  min-height: 32px; padding: 4px 11px; white-space: nowrap;
  border: 1px solid var(--ztp-line-strong); border-radius: 7px;
  background: var(--ztp-surface); color: var(--ztp-ink); font-size: 12.5px;
}
.ztp-btn:hover { background: var(--ztp-hover); }
.ztp-btn-quiet { border-color: transparent; background: transparent; color: var(--ztp-muted); }

.ztp-stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin-top: 18px; }
.ztp-stat {
  display: flex; flex-direction: column; gap: 2px;
  padding: 11px 13px; border: 1px solid var(--ztp-line); border-radius: 10px;
  background: var(--ztp-surface);
}
.ztp-stat-label { font-size: 11px; color: var(--ztp-muted); }
.ztp-stat-value { font-size: 21px; line-height: 1.25; font-weight: 650; font-variant-numeric: tabular-nums; }
.ztp-stat-hint { font-size: 11.5px; color: var(--ztp-muted); overflow-wrap: anywhere; }
.ztp-stat[data-tone="danger"] .ztp-stat-value { color: var(--ztp-danger-ink); }

.ztp-tabs { display: flex; gap: 18px; margin-top: 20px; border-bottom: 1px solid var(--ztp-line); overflow-x: auto; scrollbar-width: thin; }
.ztp-tab {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 7px 0 8px; border: 0; border-bottom: 2px solid transparent;
  background: transparent; color: var(--ztp-muted); font-size: 13px; font-weight: 500;
}
.ztp-tab:is(:hover, [aria-pressed="true"]) { color: var(--ztp-ink); }
.ztp-tab[aria-pressed="true"] { border-bottom-color: var(--ztp-accent); font-weight: 620; }
.ztp-tab[aria-pressed="true"] .ztp-tab-count { background: var(--ztp-accent-soft); color: var(--ztp-accent-ink); }
.ztp-tab-count {
  min-width: 20px; padding: 0 5px; border-radius: 999px; background: var(--ztp-soft);
  color: var(--ztp-muted); font-size: 11px; text-align: center; font-variant-numeric: tabular-nums;
}

.ztp-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
.ztp-search {
  display: inline-flex; align-items: center; gap: 6px; flex: 1 1 190px; min-width: 150px;
  padding: 5px 9px; border: 1px solid var(--ztp-line); border-radius: 7px;
  background: var(--ztp-surface); color: var(--ztp-muted);
}
.ztp-search input { flex: 1 1 auto; min-width: 0; border: 0; background: transparent; outline: none; font-size: 12.5px; }
.ztp-search input::placeholder { color: var(--ztp-muted); }
.ztp-chips { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.ztp-chip {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 3px 9px; border: 1px solid var(--ztp-line); border-radius: 999px;
  background: transparent; color: var(--ztp-muted); font-size: 11.5px;
}
.ztp-chip:hover { background: var(--ztp-hover); }
.ztp-chip[aria-pressed="true"] { border-color: var(--ztp-accent); background: var(--ztp-accent-soft); color: var(--ztp-accent-ink); font-weight: 600; }
.ztp-chip-count { font-size: 10px; font-variant-numeric: tabular-nums; opacity: .8; }
.ztp-sort { display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; color: var(--ztp-muted); }
.ztp-sort select {
  padding: 4px 6px; border: 1px solid var(--ztp-line); border-radius: 7px;
  background: var(--ztp-surface); font-size: 12px;
}

.ztp-list { display: flex; flex-direction: column; gap: 8px; margin-top: 14px; }
.ztp-empty { padding: 26px 0; text-align: center; color: var(--ztp-muted); font-size: 12.5px; }
.ztp-row {
  border: 1px solid var(--ztp-line); border-left: 3px solid var(--ztp-idle);
  border-radius: 10px; background: var(--ztp-surface); overflow: hidden;
}
.ztp-row[data-tone="accent"] { border-left-color: var(--ztp-accent); }
.ztp-row[data-tone="warn"] { border-left-color: var(--ztp-warn); }
.ztp-row[data-tone="danger"] { border-left-color: var(--ztp-danger); }
.ztp-row[data-tone="ok"] { border-left-color: var(--ztp-ok); }
.ztp-row[data-open="true"] { border-color: var(--ztp-line-strong); border-left-color: var(--ztp-line-strong); }
.ztp-row[data-open="true"][data-tone="accent"] { border-left-color: var(--ztp-accent); }
.ztp-row[data-open="true"][data-tone="warn"] { border-left-color: var(--ztp-warn); }
.ztp-row[data-open="true"][data-tone="danger"] { border-left-color: var(--ztp-danger); }
.ztp-row[data-open="true"][data-tone="ok"] { border-left-color: var(--ztp-ok); }
.ztp-row-head {
  display: flex; align-items: flex-start; gap: 12px; width: 100%;
  padding: 10px 13px; border: 0; background: transparent; text-align: left;
}
.ztp-row-head:hover { background: var(--ztp-hover); }
.ztp-row-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.ztp-row-name {
  min-width: 0;
  font-size: 13px; font-weight: 550; line-height: 1.45; overflow-wrap: anywhere;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
}
.ztp-row-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 11.5px; color: var(--ztp-muted); }
.ztp-id { font-variant-numeric: tabular-nums; }
.ztp-row-side { flex: none; display: flex; align-items: center; gap: 7px; padding-top: 1px; }
.ztp-hours { font-size: 11.5px; color: var(--ztp-muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
.ztp-due { font-size: 11.5px; color: var(--ztp-muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
.ztp-due[data-overdue="true"] { color: var(--ztp-danger-ink); font-weight: 600; }
.ztp-status { display: inline-flex; align-items: center; gap: 4px; flex: none; font-size: 11.5px; color: var(--ztp-muted); white-space: nowrap; }
.ztp-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--ztp-idle); }
.ztp-status[data-tone="accent"] .ztp-dot { background: var(--ztp-accent); }
.ztp-status[data-tone="warn"] .ztp-dot { background: var(--ztp-warn); }
.ztp-status[data-tone="danger"] .ztp-dot { background: var(--ztp-danger); }
.ztp-status[data-tone="ok"] .ztp-dot { background: var(--ztp-ok); }
.ztp-badge {
  display: inline-flex; align-items: center; justify-content: center; min-width: 26px;
  padding: 0 6px; border: 1px solid var(--ztp-line); border-radius: 5px; background: transparent;
  color: var(--ztp-ink); font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums;
}
.ztp-badge[data-tone="accent"] { border-color: color-mix(in srgb, var(--ztp-accent) 60%, var(--ztp-line)); }
.ztp-badge[data-tone="warn"] { border-color: var(--ztp-warn); }
.ztp-badge[data-tone="danger"] { border-color: var(--ztp-danger); }
.ztp-chevron { display: inline-flex; color: var(--ztp-muted); transition: transform .14s ease; }
.ztp-chevron[data-open="true"] { transform: rotate(90deg); }

.ztp-detail {
  border-top: 1px solid var(--ztp-line);
  padding: 13px 15px 15px;
  background: color-mix(in srgb, var(--ztp-ink) 3.5%, var(--ztp-surface));
  /* 左侧任务内容，右侧操作栏 */
  display: grid;
  grid-template-columns: minmax(0, 1fr) 232px;
  column-gap: 20px;
  align-items: start;
}
.ztp-detail > * { grid-column: 1; min-width: 0; }
.ztp-detail > .ztp-ops {
  grid-column: 2;
  grid-row: 1 / span 20;
  margin-top: 0; padding-top: 0; border-top: 0;
  border-left: 1px solid var(--ztp-line);
  padding-left: 16px;
}
.ztp-detail > .ztp-ops .ztp-ops-buttons { flex-direction: column; align-items: stretch; gap: 6px; }
.ztp-detail > .ztp-ops .ztp-ops-buttons .ztp-btn { justify-content: flex-start; }
.ztp-detail > .ztp-ops .ztp-ops-spacer,
.ztp-detail > .ztp-ops .ztp-ops-extra {
  flex-direction: column; align-items: stretch; gap: 2px;
  margin-left: 0; margin-top: 6px; padding-top: 8px;
  border-top: 1px solid var(--ztp-line);
}
.ztp-detail > .ztp-ops .ztp-ops-spacer .ztp-btn,
.ztp-detail > .ztp-ops .ztp-ops-extra .ztp-btn { justify-content: flex-start; }

/* 顶部元信息：一行内联「标签 值」，空值不占位 */
.ztp-kvs { display: flex; align-items: baseline; gap: 6px 18px; flex-wrap: wrap; }
.ztp-kv { display: inline-flex; align-items: baseline; gap: 6px; min-width: 0; }
.ztp-k { font-size: 11px; color: var(--ztp-muted); white-space: nowrap; }
.ztp-v { font-size: 12.5px; overflow-wrap: anywhere; }

/* 工时卡：我的 / 合计 两组数字 + 进度条 */
.ztp-hours-card {
  margin-top: 12px; padding: 9px 11px 10px; border-radius: 9px;
  border: 1px solid var(--ztp-line); background: var(--ztp-surface);
}
.ztp-hours-line { display: flex; align-items: center; gap: 8px 18px; flex-wrap: wrap; font-size: 11.5px; color: var(--ztp-muted); }
.ztp-hours-group { display: inline-flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.ztp-hours-percent { margin-left: auto; color: var(--ztp-muted); font-variant-numeric: tabular-nums; }
.ztp-num { font-variant-numeric: tabular-nums; color: var(--ztp-ink); }
.ztp-tag {
  display: inline-flex; align-items: center; padding: 0 5px; border-radius: 4px;
  background: var(--ztp-soft); color: var(--ztp-muted);
  font-size: 10px; font-weight: 600; line-height: 16px; white-space: nowrap;
}
.ztp-bar { margin-top: 7px; height: 5px; border-radius: 999px; background: var(--ztp-track); overflow: hidden; }
.ztp-bar > span { display: block; height: 100%; border-radius: 999px; background: var(--ztp-accent); }
.ztp-bar > span[data-overrun="true"] { background: var(--ztp-danger); }
.ztp-overrun { color: var(--ztp-danger-ink); font-weight: 600; }

.ztp-block { margin-top: 15px; min-width: 0; }
.ztp-block h3 { font-size: 12px; font-weight: 620; color: var(--ztp-ink); }
.ztp-desc {
  /* 212.5 = 10 行 × 21.25，裁切点落在整行上，避免切半行 */
  margin-top: 5px; max-height: 212.5px; overflow: auto; scrollbar-width: thin;
  font-family: inherit; font-size: 12.5px; line-height: 1.7;
  white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ztp-ink);
}

/* 多人分工：三列数字表 */
.ztp-team-table { margin-top: 6px; display: flex; flex-direction: column; max-width: 430px; }
.ztp-team-row {
  display: grid; grid-template-columns: minmax(0, 1fr) 64px 64px 64px;
  align-items: center; gap: 8px; padding: 3px 0; font-size: 12px;
}
.ztp-team-row .ztp-num { text-align: right; }
.ztp-team-head { color: var(--ztp-muted); font-size: 10.5px; }
.ztp-team-head .ztp-num { color: var(--ztp-muted); }
.ztp-team-name { display: inline-flex; align-items: center; gap: 6px; min-width: 0; font-weight: 550; }

/* 动态：固定列宽，让时间/人/动作对齐 */
.ztp-actions { list-style: none; padding: 0; margin-top: 6px; display: flex; flex-direction: column; gap: 5px; }
.ztp-actions { gap: 8px; }
.ztp-actions li {
  display: grid; grid-template-columns: 74px 76px 84px minmax(0, 1fr);
  align-items: baseline; gap: 8px; font-size: 11.5px;
}
.ztp-act-date { color: var(--ztp-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.ztp-act-actor { color: var(--ztp-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ztp-act-comment { color: var(--ztp-muted); overflow-wrap: anywhere; }

.ztp-ops-spacer { display: flex; align-items: center; gap: 4px; margin-left: auto; }
.ztp-ops-extra { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; margin-top: 8px; }

/* 深色主题：底板被提亮后比卡片还亮，这里把工时卡补回「浮起」的层次 */
:where(body[data-ds-dark-theme]) .ztp-hours-card { background: color-mix(in srgb, #fff 5%, var(--ztp-surface)); }
:where(body[data-ds-dark-theme]) .ztp-tag {
  background: rgba(255, 255, 255, 0.1);
  color: color-mix(in srgb, var(--ztp-muted) 65%, var(--ztp-ink));
}
.ztp-note { font-size: 11.5px; color: var(--ztp-muted); overflow-wrap: anywhere; }
.ztp-error { color: var(--ztp-danger-ink); }
.ztp-fail {
  margin-top: 20px; padding: 16px; display: flex; flex-direction: column; gap: 8px; align-items: flex-start;
  border: 1px solid color-mix(in srgb, var(--ztp-danger) 40%, var(--ztp-line)); border-radius: 10px;
  background: color-mix(in srgb, var(--ztp-danger) 7%, var(--ztp-surface));
}
.ztp-fail-title { font-size: 13px; font-weight: 620; color: var(--ztp-danger-ink); }
.ztp-banner {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  margin-top: 14px; padding: 7px 10px; border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--ztp-warn) 42%, var(--ztp-line));
  background: color-mix(in srgb, var(--ztp-warn) 8%, var(--ztp-surface));
  color: var(--ztp-ink); font-size: 11.5px;
}
.ztp-banner-text { flex: 1 1 200px; min-width: 0; overflow-wrap: anywhere; }
.ztp-banner .ztp-btn-quiet { color: var(--ztp-ink); }
.ztp-banner-new {
  border-color: color-mix(in srgb, var(--ztp-accent) 38%, var(--ztp-line));
  background: color-mix(in srgb, var(--ztp-accent) 8%, var(--ztp-surface));
}
.ztp-banner-done {
  border-color: color-mix(in srgb, var(--ztp-ok) 45%, var(--ztp-line));
  background: color-mix(in srgb, var(--ztp-ok) 9%, var(--ztp-surface));
}
.ztp-footer { margin-top: 18px; padding-top: 10px; border-top: 1px solid var(--ztp-line); }

.ztp-new {
  display: inline-flex; align-items: center; justify-content: center;
  padding: 0 5px; border-radius: 4px; background: var(--ztp-accent-soft); color: var(--ztp-accent-ink);
  font-size: 10px; font-weight: 600; line-height: 15px;
}

.ztp-ops { margin-top: 16px; padding-top: 12px; border-top: 1px dashed var(--ztp-line); }
.ztp-ops .ztp-note { margin-top: 7px; }
.ztp-ops-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.ztp-ops-buttons { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; margin-top: 8px; }
/* 主操作：强调色描边 + 淡底，不用实心黑块 */
.ztp-btn-primary {
  border-color: color-mix(in srgb, var(--ztp-accent) 52%, var(--ztp-line-strong));
  background: var(--ztp-accent-soft); color: var(--ztp-accent-ink); font-weight: 620;
}
.ztp-btn-primary:not(:disabled):hover { background: color-mix(in srgb, var(--ztp-accent) 20%, var(--ztp-surface)); }
.ztp-btn-confirm { border-color: var(--ztp-danger); color: var(--ztp-danger-ink); font-weight: 620; }
.ztp-btn-confirm:hover { background: color-mix(in srgb, var(--ztp-danger) 10%, var(--ztp-surface)); }
.ztp-form {
  margin-top: 10px; padding: 11px 12px; display: flex; flex-direction: column; gap: 9px;
  border: 1px solid var(--ztp-line); border-radius: 9px; background: var(--ztp-surface);
}
.ztp-form-title { font-size: 12px; font-weight: 620; }
.ztp-field-block { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.ztp-field-label { font-size: 11px; color: var(--ztp-muted); }
.ztp-field-block input, .ztp-field-block textarea, .ztp-field-block select {
  width: 100%; padding: 5px 8px; border: 1px solid var(--ztp-line-strong); border-radius: 7px;
  background: var(--ztp-surface); color: var(--ztp-ink); font-size: 12.5px; line-height: 1.5;
  font-family: inherit; resize: vertical;
}
.ztp-field-block input[type="number"] { width: 120px; }
.ztp-field-block :is(input, textarea):disabled { opacity: .6; }
.ztp-form-actions { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.ztp-form-error { font-size: 11.5px; color: var(--ztp-danger-ink); overflow-wrap: anywhere; }
.ztp-plan {
  display: flex; flex-direction: column; gap: 2px;
  padding: 8px 10px; border-radius: 8px; font-size: 11.5px;
  background: color-mix(in srgb, var(--ztp-ink) 5%, var(--ztp-surface));
}
.ztp-plan strong { font-size: 11.5px; font-weight: 650; color: var(--ztp-ink); }
.ztp-plan-line { overflow-wrap: anywhere; }
.ztp-plan-done { border: 1px solid color-mix(in srgb, var(--ztp-ok) 45%, var(--ztp-line)); }
.ztp-plan-warn {
  border: 1px solid color-mix(in srgb, var(--ztp-warn) 55%, var(--ztp-line));
  background: color-mix(in srgb, var(--ztp-warn) 9%, var(--ztp-surface));
}

/* 侧栏角标在面板之外，只能用全局令牌 */
.ztp-settings { margin-top: 16px; display: flex; flex-direction: column; gap: 14px; max-width: 860px; }
.ztp-setup {
  margin-top: 18px; padding: 16px 18px 6px; max-width: 900px;
  border: 1px solid var(--ztp-line-strong); border-radius: 12px; background: var(--ztp-surface);
  display: flex; flex-direction: column; gap: 8px;
}
.ztp-setup h2 { font-size: 17px; line-height: 1.4; font-weight: 650; }
.ztp-setup .ztp-settings { margin-top: 4px; }
.ztp-set-block {
  padding: 13px 14px; display: flex; flex-direction: column; gap: 10px;
  border: 1px solid var(--ztp-line); border-radius: 10px; background: var(--ztp-surface);
}
.ztp-set-block h3 { font-size: 12.5px; font-weight: 620; }
.ztp-set-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px 14px; }
.ztp-set-actions { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.ztp-map-list { display: flex; flex-direction: column; gap: 6px; }
.ztp-map-row {
  display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
  border-radius: 8px; transition: background-color .12s ease, box-shadow .12s ease;
}
.ztp-map-row[data-drag="true"] { opacity: .45; }
.ztp-map-row[data-over="true"] {
  background: color-mix(in srgb, var(--ztp-ink) 6%, transparent);
}
.ztp-map-row[data-dir="before"] { box-shadow: inset 0 2px 0 var(--ztp-ink); }
.ztp-map-row[data-dir="after"] { box-shadow: inset 0 -2px 0 var(--ztp-ink); }
.ztp-map-grip {
  flex: none; display: inline-flex; align-items: center; justify-content: center;
  width: 14px; height: 26px; border-radius: 5px; cursor: grab;
  color: var(--ztp-muted); font-size: 14px; line-height: 1;
  user-select: none; -webkit-user-select: none;
}
.ztp-map-grip:hover { color: var(--ztp-ink); background: color-mix(in srgb, var(--ztp-ink) 8%, transparent); }
.ztp-map-grip:active { cursor: grabbing; }
.ztp-map-grip:focus-visible { outline: 2px solid var(--ztp-ink); outline-offset: 1px; }
.ztp-map-index {
  flex: none; min-width: 12px; text-align: right;
  color: var(--ztp-muted); font-size: 10.5px; font-variant-numeric: tabular-nums;
}
.ztp-map-row input {
  flex: 1 1 120px; min-width: 0; padding: 5px 8px;
  border: 1px solid var(--ztp-line-strong); border-radius: 7px;
  background: var(--ztp-surface); color: var(--ztp-ink); font: inherit; font-size: 12.5px;
}
.ztp-map-arrow { color: var(--ztp-muted); font-size: 12px; }
.ztp-map-missing {
  flex: none; padding: 0 5px; border-radius: 4px; line-height: 16px;
  background: color-mix(in srgb, var(--ztp-warn) 14%, transparent);
  color: var(--ztp-danger-ink); font-size: 10px; font-weight: 600;
}
.ztp-ok { color: var(--ztp-ok); }

.ztp-trailing {
  display: inline-flex; align-items: center; justify-content: center; gap: 4px;
  min-width: 16px; height: 16px; padding: 0 4px; border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-hover, #eff2f6);
  color: var(--dsw-alias-label-secondary, #536174);
  font-size: 10px; font-weight: 650; line-height: 1; font-variant-numeric: tabular-nums;
}
.ztp-trailing[data-urgent="true"] {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #bc4044) 16%, transparent);
  color: var(--dsw-alias-state-error-primary, #bc4044);
}
.ztp-trailing-wrap { display: inline-flex; align-items: center; }
.ztp-trailing-dot {
  display: inline-block; flex: none; width: 5px; height: 5px; border-radius: 50%;
  background: var(--dsw-alias-state-error-primary, #bc4044);
}
.ztp-trailing-quiet { background: var(--dsw-alias-state-idle-primary, #7d8998); }
.ztp-sr {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0;
}

@container (max-width: 820px) {
  /* 窄面板：两栏收成一栏，操作回到内容下方 */
  .ztp-detail { display: block; }
  .ztp-detail > .ztp-ops {
    grid-column: auto; grid-row: auto;
    margin-top: 16px; padding-top: 12px;
    border-top: 1px dashed var(--ztp-line);
    border-left: 0; padding-left: 0;
  }
  .ztp-detail > .ztp-ops .ztp-ops-buttons { flex-direction: row; align-items: center; flex-wrap: wrap; }
  .ztp-detail > .ztp-ops .ztp-ops-spacer,
  .ztp-detail > .ztp-ops .ztp-ops-extra {
    flex-direction: row; align-items: center; flex-wrap: wrap;
    margin-left: auto; margin-top: 0; padding-top: 0; border-top: 0;
  }
}
@container (max-width: 660px) {
  .ztp-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .ztp-row-side .ztp-hours { display: none; }
  .ztp-stat-value { font-size: 18px; }
  .ztp-shell { padding-top: 20px; }
}
@container (max-width: 560px) {
  /* 窄宽度下动态行改成换行流，避免四列挤在一起 */
  .ztp-actions li { display: flex; flex-wrap: wrap; gap: 3px 8px; }
  .ztp-team-row { grid-template-columns: minmax(0, 1fr) 52px 52px 52px; }
}
@container (max-width: 430px) {
  .ztp-stat { padding: 8px 10px; }
  .ztp-stat-value { font-size: 16px; }
  .ztp-stat-hint { display: none; }
  .ztp-row-meta .ztp-id { display: none; }
  .ztp-row-side { gap: 5px; }
}
`

    function injectCss() {
      if (typeof document === 'undefined') return () => {}
      const selector = 'style[data-plugin-css="dsh-zentao-panel/panel.css"]'
      document.querySelector(selector)?.remove()
      const tag = document.createElement('style')
      tag.dataset.plugin = 'dsh-zentao-panel'
      tag.dataset.pluginCss = 'dsh-zentao-panel/panel.css'
      tag.textContent = PANEL_CSS
      document.head.appendChild(tag)
      return () => {
        tag.remove()
      }
    }

    /* ------------------------------ 装配 ------------------------------ */

    function apply(ctx) {
      ctx.effect(
        () =>
          ctx.locale.register(NS, {
            zh,
            en,
          }),
        'dsh-zentao-panel: dictionaries',
      )
      ctx.effect(injectCss, 'dsh-zentao-panel: styles')
      const t = ctx.locale.bind(NS)

      /** 设置页保存后的映射，覆盖内置默认表。 */
      let activeMapping = PROJECT_WORKSPACES
      let activeDefault = ''
      /** 宿主工作区注册表给的权威清单；拿不到时才回落到「会话反推」。 */
      let activeSpaces = null
      const setWorkspaceList = (list) => {
        activeSpaces =
          Array.isArray(list) && list.length > 0
            ? list
                .filter((row) => row !== null && typeof row === 'object' && typeof row.folder === 'string')
                .map((row) => ({ workspaceId: row.id, folders: [row.folder] }))
            : null
      }
      const setWorkspaceMapping = (rows, defaultFolder) => {
        activeMapping = Array.isArray(rows) && rows.length > 0 ? rows : PROJECT_WORKSPACES
        activeDefault = typeof defaultFolder === 'string' ? defaultFolder.trim() : ''
      }

      const resolveKickoff = (row) => {
        let spaces = activeSpaces
        if (spaces === null) {
          const sessions = ctx.get('sessions')
          spaces = sessions === undefined ? [] : workspaceIndex(sessions)
        }
        try {
          return resolveTarget(spaces, row, activeMapping, activeDefault)
        } catch {
          return { status: 'none', folder: '', workspaceId: null, fallback: '' }
        }
      }

      /**
       * 一键开工：在匹配到的工作区开一个新会话，把这单的上下文填进草稿（不自动发送）。
       * `whenDraftExists: 'append'` 保证不覆盖用户已经打了一半的内容。
       */
      const openDraft = (prompt, row) => {
        const uiWorkspace = ctx.get('uiWorkspace')
        if (uiWorkspace === undefined) return 'unavailable'
        const target = row === null || row === undefined ? { workspaceId: null } : resolveKickoff(row)
        const workspaceId = target.workspaceId === null || target.workspaceId === undefined ? undefined : target.workspaceId
        try {
          // 用 replace：连点两次「开工」不应该把两张单的上下文叠进同一段草稿
          uiWorkspace.startSession(workspaceId, { prompt, whenDraftExists: 'replace' })
          return 'ok'
        } catch {
          return 'failed'
        }
      }

      /** 给界面用：这单会开在哪个工作区，以及为什么。 */
      const targetWorkspace = (row) =>
        row === null || row === undefined
          ? { status: 'none', folder: '', fallback: '' }
          : resolveKickoff(row)

      ctx.slots.inject('main', () =>
        ctx.slots.register(
          {
            name: 'main',
            key: PANEL_ID,
            locale: NS,
            inject: () => ({ t, openDraft, targetWorkspace, setWorkspaceMapping, setWorkspaceList }),
          },
          ZentaoPage,
        ),
      )
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          {
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 60,
            label: () => t('panel'),
            locale: NS,
          },
          PanelIcon,
        ),
      )
      // 侧栏角标：逾期 + 今天到期的条数，0 时不占位
      ctx.slots.inject('sidebar.panellist.trailing', () =>
        ctx.slots.register(
          {
            name: 'sidebar.panellist.trailing',
            id: PANEL_ID,
            order: 0,
          },
          PanelBadge,
        ),
      )
    }

    return { inject: ['slots', 'locale'], apply }
  },
})
