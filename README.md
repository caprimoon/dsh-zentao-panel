# dsh-zentao-panel · 禅道待办

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）用的禅道（ZenTao）插件：侧栏【记忆】下方多一个「禅道」入口，右侧是一块「我的未完成任务 / 未关闭 Bug」看板；同一套能力也以 **agent 工具**开放，所以模型不需要额外技能、也不需要开浏览器就能读写禅道。

> 适配禅道开源版 20.x（在 20.7.1 上实测）。只依赖 Node 内置模块，无第三方运行时依赖。

## 能力

**面板（给人看）**

- 4 张统计卡：未完成任务 / 未关闭 Bug / 剩余工时 / 逾期；侧栏入口常驻角标显示未完成条数，有逾期或今天到期时转红
- 任务 / Bug 双页签，搜索、状态筛选、排序（优先级 / 截止 / 剩余 / 单号）
- 行内展开详情：状态、优先级、指派、工时卡（我的 / 合计 + 进度条）、描述、多人分工三列数字表、最近动态
- 每行三个写操作，都是「填表 → **预览计划** → 确认提交」：
  - **开工**：按任务标题/项目关键字匹配工作区，把单子上下文填进新会话草稿（不自动发送）
  - **完成任务**：本次消耗工时 + 备注；多人任务只结束你那一份
  - **解决 Bug**：解决方案与解决版本取自禅道真实表单选项
  - **加备注**：任务和 Bug 都支持
- 打开时每 5 分钟自动刷新，并标出上次查看之后新指派给你的单子
- 首次打开、或账号被拒时，直接显示**连接表单**（地址 / 账号 / 密码），不用去别的页面找

**Agent 工具（给模型用）**

| 工具 | 作用 |
| --- | --- |
| `zentao_worklist` | 我的未完成任务与未关闭 Bug（表格，含状态、优先级、项目、剩余、逾期） |
| `zentao_detail` | 单条任务 / Bug 详情（描述、工时、多人分工、最近动态） |
| `zentao_finish_task` | 完成任务，默认 dry-run，`confirm: true` 才写 |
| `zentao_comment` | 加备注，同上 |
| `zentao_resolve_bug` | 解决 Bug，默认返回可用解决方案，`confirm: true` 才写 |

工具和面板共用同一份配置与同一套代码，所以两边的行为、校验、回读校验完全一致。

## 取数方式：纯 HTTP，不用浏览器

整个插件（面板、agent 工具、命令行）都只走禅道页面自己的接口，**不经过 chrome-devtools / 无头浏览器**，也不需要 Chrome 开着：

| 用途 | 接口 |
| --- | --- |
| 登录 | `GET /user-refreshRandom.html` → `POST /user-login.html`（`password = md5(md5(明文) + rand)`，cookie 会话自己维护） |
| 我的列表 | `GET /my-work-task-assignedTo-0-id_desc-<recTotal>-<recPerPage>-<pageID>.json`、`/my-work-bug-assignedTo-0-id_desc-...json` |
| 任务详情 | `GET /task-view-<id>.json`（描述、多人分工、附件、动态、执行名） |
| Bug 详情 | `GET /bug-view-<id>.json`（复现步骤、解决方案、动态） |

两个容易踩的坑：

- **列表分页只认 path-info 段**。`?pageID=2` 会被禅道忽略、永远回第 1 页——0.10.0 就是这样只拿到前 20 条，面板比禅道少算。现在按 `--id_desc-0-<PAGE_SIZE>-<pageID>.json` 取，并拿 `pager.recTotal` 与实际行数对账（不一致会在工具输出里提示）。
- 列表 `.json` 是「外层 JSON 里塞了一段字符串形式的 JSON」，要 `JSON.parse` 两次。

命令行工具（只用 Python 标准库，不用装依赖，便于排查「到底该显示几条」）：

```bash
python scripts/zentao.py list              # 未完成任务 + 未关闭 Bug，自动翻页取全
python scripts/zentao.py list --json       # 原始 JSON，方便和禅道页面核对
python scripts/zentao.py show task 2563    # 任务详情
python scripts/zentao.py show bug 1717     # Bug 详情
```

它读同一份配置（环境变量 → `~/.dsh/.zentao-panel/settings.json` → 宿主凭证里的 `ZENTAO_PASSWORD`），只读不写。

## 安装

**方式一：本地目录安装（当前最稳）**

```bash
git clone https://github.com/caprimoon/dsh-zentao-panel.git
```

然后在 DSH 的 **插件** 页面 →「添加插件」→ 选择这个目录；或用插件管理工具执行 `install_bundle`，target 传该目录的绝对路径。装好即生效，无需重启。

**方式二：从插件市场索引**

如果你的 DSH 配置了插件市场索引，可直接从索引里安装（见下方「索引」一节）。

## 配置

首次点开侧栏「禅道」会直接看到连接表单，填三项即可：

| 字段 | 说明 |
| --- | --- |
| 禅道地址 | 例如 `http://your-zentao-host/zentao` |
| 账号 / 密码 | 你自己的禅道账号；密码存进 DSH 的系统凭证（`credentials`），不写进配置文件 |
| 开工工作区映射 | 可选。「关键字 → 工作区文件夹名」列表，例如 `森兰 → my-web-project`；命中关键字就把新会话开在那个工作区，未命中用默认工作区（留空则用当前工作区）。逗号分隔的关键字任一命中即可；要让几个词同时出现才算命中，用 `+` 连成一个关键字（如 `东浩+大屏`），并把更具体的行放在前面，因为按顺序先中先得。列表支持拖拽排序（拖左侧把手，或聚焦后按 ↑ ↓），拖动后记得点保存 |

配置存放位置：

- 地址 / 账号 / 工作区映射：`<profile>/.zentao-panel/settings.json`（删掉即恢复默认；`requests.log` 只记写操作与错误，方便排错）
- 密码：DSH 系统凭证 `ZENTAO_PASSWORD`
- 环境变量优先级最高：`ZENTAO_BASE_URL` / `ZENTAO_ACCOUNT` / `ZENTAO_PASSWORD`

## 安全边界

- **写操作默认 dry-run**：面板里先出计划再确认；工具必须显式传 `confirm: true`。
- **提交以回读为准**：完成任务查「你的分工=done 且已耗 ≥ 原值+本次工时」，解决 Bug 查 `status=resolved` 且 `resolution` 一致，加备注只在**提交后新出现的动态**里找这段文字——不信接口返回的 `success`。
- 状态守卫：已完成的任务不能重复完成；非「激活」状态的 Bug 不能解决；「重复Bug」必须填被重复的单号。
- 写回走的是**禅道页面同款表单接口**（`task-finish-*` / `bug-resolve-*` / `action-comment-*`），与在浏览器里点按钮等价，不碰数据库。

## 已知限制

- **开工工作区匹配依赖 DSH 的工作区注册表**：只有 DSH 里已存在的工作区才能切过去；映射里写了不存在的目录会在设置页标「未找到」，开工时回落到默认工作区。
- 禅道 20.x 的「解决 Bug」表单是 zui picker 渲染的，选项是从表单 HTML 里解析的；不同版本若改了字段名，需要跟着调 `parsePickerItems`。
- 目前只支持「解决 Bug」，**关闭 / 激活 / 指派** 还没做。
- 写操作的可用性取决于你账号在禅道里的权限（没有权限时表单打不开，会明确报错而不是静默失败）。

## 开发

```bash
# 冒烟测试：不安装插件，用假 ctx 驱动 Host 半
node scripts/smoke.mjs

# 想跑全量在线用例，放一份 scripts/.smoke.local.json（不入库）
# { "baseUrl": "http://...", "account": "...", "password": "..." }
# 或者设 ZENTAO_ACCOUNT / ZENTAO_PASSWORD 环境变量
```

### 发布新版本

一条命令走完「升版本 → 冒烟 → 提交打 tag → 推送 → 同步插件索引 → 等 Pages 生效」：

```bash
node scripts/release.mjs patch        # 0.9.0 → 0.9.1
node scripts/release.mjs minor        # 0.9.0 → 0.10.0
node scripts/release.mjs 1.0.0        # 指定版本
node scripts/release.mjs patch --dry-run   # 只打印计划，不写不推
```

它会做这几件事，任何一步失败都立即中止、不会留下半成品：

1. 检查工作区干净（否则中止）、算出新版本号
2. 跑 `scripts/smoke.mjs`（没配凭证时会跳过在线用例并明确提示）
3. 提交、打 `vX.Y.Z` tag、推送插件仓库
4. 把索引仓库 `build-index.mjs` 里本插件的 `version` / `publishTimestamp` / `commit` 指向新提交
5. 用官方校验器重新生成索引（`ELECTRON_RUN_AS_NODE` + `parseMarketIndex`），并**校验索引里的 commit 就是本次的 commit**，不一致就中止
6. 提交并推送索引仓库
7. 轮询站点，确认线上索引已指向新版本

其他参数：`--index <path>`（索引仓库路径，默认 `../dsh-plugin-index`）、`--electron <path>`、`--skip-smoke`、`--no-push`、`--allow-dirty`。

> 索引是 git 源 + 固定 commit，所以**必须**同步，否则市场里装到的还是旧版本。这个脚本就是为了避免漏掉这一步。

`scripts/smoke.mjs` 覆盖：取数、详情、设置读写与校验、写回 dry-run、Bug 解决选项解析、工具 `execute`/`render`、以及「未配置时返回 401 + `code=zentao-not-configured`」这条首启路径。

目录结构：

```
index.js          Host 半：取数、写回、HTTP 路由、agent 工具
client.js         Client 半：侧栏入口、看板、写回表单、设置页
scripts/zentao.py 命令行取数（纯 Python 标准库，只读）
cordis.patch.yml  组合包补丁（插入 zentao-panel 行）
locale/            插件页显示用的中英文元信息
docs/              插件详情页用的预览图
icon.svg          插件图标
```

## 索引

本插件收录在 <https://caprimoon.github.io/dsh-plugin-index/>（索引仓库：<https://github.com/caprimoon/dsh-plugin-index>）。

## License

MIT
