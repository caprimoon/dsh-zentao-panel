#!/usr/bin/env node
// 一键发布：升版本 → 跑冒烟 → 提交打 tag → 推送 → 同步插件索引 → 等 Pages 生效
//
//   node scripts/release.mjs patch            # 0.9.0 → 0.9.1
//   node scripts/release.mjs minor            # 0.9.0 → 0.10.0
//   node scripts/release.mjs major
//   node scripts/release.mjs 1.2.0            # 指定版本
//   node scripts/release.mjs patch --dry-run  # 只打印计划，不动 git、不推送
//
// 可选参数：
//   --index <path>   索引仓库路径（默认 ../dsh-plugin-index，也可用 DSH_INDEX_DIR）
//   --electron <path> Electron 可执行文件（生成索引时用 ELECTRON_RUN_AS_NODE 跑校验器）
//   --skip-smoke     跳过冒烟测试（不推荐）
//   --no-push        只提交，不推送
//   --allow-dirty    允许工作区有未提交改动（不推荐）
//
// 退出码：0 成功；1 失败（每一步失败都会打印原因并中止，不会带着半成品继续）

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PKG_NAME = 'dsh-zentao-panel'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(`--${name}`)
const value = (name) => {
  const at = argv.indexOf(`--${name}`)
  return at >= 0 && argv[at + 1] && !argv[at + 1].startsWith('--') ? argv[at + 1] : null
}

const dryRun = flag('dry-run')
const noPush = flag('no-push') || dryRun
const skipSmoke = flag('skip-smoke')
const allowDirty = flag('allow-dirty')

const INDEX_DIR = resolve(value('index') ?? process.env.DSH_INDEX_DIR ?? join(PLUGIN_ROOT, '..', 'dsh-plugin-index'))
const ELECTRON =
  value('electron') ??
  process.env.DSH_ELECTRON ??
  ['D:/software/deepseek harness/DeepSeek Harness.exe', 'C:/Program Files/DeepSeek Harness/DeepSeek Harness.exe'].find((path) =>
    existsSync(path),
  )

const log = (message) => console.log(message)
const step = (index, message) => console.log(`\n[${index}] ${message}`)
const fail = (message) => {
  console.error(`\n✗ ${message}`)
  process.exit(1)
}

/** 用固定数组参数跑命令，避免 PowerShell / cmd 的引号差异。 */
const run = (command, args, options = {}) => {
  log(`  $ ${command} ${args.join(' ')}`)
  if (dryRun && options.mutating !== false) {
    log('    (dry-run: 已跳过)')
    return ''
  }
  try {
    return execFileSync(command, args, {
      cwd: options.cwd ?? PLUGIN_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch (error) {
    const detail = `${error.stderr ?? ''}${error.stdout ?? ''}`.trim()
    fail(`命令失败：${command} ${args.join(' ')}\n${detail.split('\n').slice(-12).join('\n')}`)
  }
}

const git = (args, options = {}) => run('git', args, options)
const gh = (args, options = {}) => run('gh', args, options)

/** 升版本：patch / minor / major / 显式版本号。 */
const bump = (current, requested) => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(current)
  if (match === null) fail(`当前版本号不像 semver：${current}`)
  const [major, minor, patch] = match.slice(1).map(Number)
  const next =
    requested === 'patch'
      ? `${major}.${minor}.${patch + 1}`
      : requested === 'minor'
        ? `${major}.${minor + 1}.0`
        : requested === 'major'
          ? `${major + 1}.0.0`
          : requested
  if (!/^\d+\.\d+\.\d+$/.test(next ?? '')) fail(`版本参数不对：${requested}（用 patch / minor / major 或 x.y.z）`)
  return next
}

/* ------------------------------ 0. 前置检查 ------------------------------ */

const requested = argv.find((item) => !item.startsWith('--') && /^(patch|minor|major|\d+\.\d+\.\d+)$/.test(item))
if (requested === undefined) {
  fail('用法：node scripts/release.mjs <patch|minor|major|x.y.z> [--dry-run] [--index <path>]')
}

const pkgPath = join(PLUGIN_ROOT, 'package.json')
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
const nextVersion = bump(pkg.version, requested)

step(0, '前置检查')
log(`  插件目录 : ${PLUGIN_ROOT}`)
log(`  索引目录 : ${INDEX_DIR}`)
log(`  版本     : ${pkg.version} → ${nextVersion}`)
log(`  模式     : ${dryRun ? 'dry-run（不写、不推）' : noPush ? '提交但不推送' : '完整发布'}`)
if (!existsSync(join(INDEX_DIR, 'build-index.mjs'))) fail(`索引目录里没有 build-index.mjs：${INDEX_DIR}（用 --index 指定）`)
const dirty = git(['status', '--porcelain'], { mutating: false })
if (dirty.length > 0 && !allowDirty) {
  fail(`工作区有未提交改动，先提交或加 --allow-dirty：\n${dirty.split('\n').map((line) => `    ${line}`).join('\n')}`)
}

/* ------------------------------ 1. 升版本 ------------------------------ */

step(1, '写入新版本号')
if (dryRun) {
  log(`  (dry-run) package.json version → ${nextVersion}`)
} else {
  pkg.version = nextVersion
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  log(`  package.json version = ${nextVersion}`)
}

/* ------------------------------ 2. 冒烟测试 ------------------------------ */

step(2, skipSmoke ? '冒烟测试（已按 --skip-smoke 跳过）' : '跑冒烟测试')
if (!skipSmoke) {
  const smoke = spawnSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'smoke.mjs')], {
    cwd: PLUGIN_ROOT,
    encoding: 'utf8',
  })
  const output = `${smoke.stdout ?? ''}${smoke.stderr ?? ''}`
  if (smoke.status !== 0) fail(`冒烟测试失败：\n${output.split('\n').slice(-25).join('\n')}`)
  const skipped = output.includes('SKIP online cases')
  log(skipped ? '  冒烟通过（未配凭证，在线用例被跳过——发布前建议配好凭证跑一次全量）' : '  冒烟通过')
}

/* --------------------------- 3. 提交并推送插件 --------------------------- */

step(3, '提交并推送插件仓库')
git(['add', '-A'])
const shortStat = git(['diff', '--cached', '--stat'], { mutating: false })
if (shortStat.length === 0) log('  没有文件变化，仅提交版本号')
git(['commit', '-m', `release: v${nextVersion}`])
git(['tag', '-a', `v${nextVersion}`, '-m', `v${nextVersion}`])
const newSha = dryRun
  ? '<dry-run-sha>'
  : git(['rev-parse', 'HEAD'], { mutating: false })
const commitTimestamp = dryRun ? Math.floor(Date.now() / 1000) : Number(git(['log', '-1', '--format=%ct'], { mutating: false }))
if (noPush) {
  log(`  (未推送) 本地 commit ${dryRun ? '<dry-run>' : newSha.slice(0, 7)}，tag v${nextVersion}`)
} else {
  git(['push', 'origin', 'HEAD', '--follow-tags'])
  log(`  已推送 commit ${newSha.slice(0, 7)} + tag v${nextVersion}`)
}

/* --------------------------- 4. 同步插件索引 --------------------------- */

step(4, '更新索引仓库 build-index.mjs')
const buildPath = join(INDEX_DIR, 'build-index.mjs')
let build = readFileSync(buildPath, 'utf8')

// a) 时间戳常量：const zentaoPanelTs = <ts> // <sha>, <iso>
const tsPattern = /(const zentaoPanelTs = )(\d+)( \/\/ )([^,\n]+)(, )?/
if (!tsPattern.test(build)) fail('索引脚本里找不到 zentaoPanelTs 常量，索引结构可能变了，请手动确认')
build = build.replace(tsPattern, `$1${commitTimestamp}$3${newSha.slice(0, 7)}, ${new Date(commitTimestamp * 1000).toISOString()}$5`)

// b) 插件块内的 version / publishTimestamp / commit
const blockStart = build.indexOf(`name: '${PKG_NAME}'`)
if (blockStart < 0) fail(`索引脚本里找不到 ${PKG_NAME} 条目`)
const blockEnd = build.indexOf('\n    },', blockStart)
if (blockEnd < 0) fail('索引脚本里条目结尾不好定位，请手动确认')
let block = build.slice(blockStart, blockEnd)
const bumpField = (label, pattern, replacement) => {
  if (!pattern.test(block)) fail(`条目里找不到 ${label}，请手动确认`)
  block = block.replace(pattern, replacement)
}
bumpField('version', /(version: ')[^']+(')/, `$1${nextVersion}$2`)
bumpField('commit', /(commit: ')[0-9a-f]+(')/, `$1${newSha}$2`)
// publishTimestamp 引用顶部的 zentaoPanelTs 常量（已在上一段更新），这里只确认它没被改成字面量
if (!block.includes('publishTimestamp: zentaoPanelTs')) {
  fail('条目里的 publishTimestamp 没有引用 zentaoPanelTs 常量，请手动确认')
}
build = build.slice(0, blockStart) + block + build.slice(blockEnd)
if (dryRun) {
  // dry-run 必须零副作用：只把会变的字段打出来
  log('  (dry-run) 将改为：')
  for (const line of block.split('\n')) {
    if (/version:|publishTimestamp:|commit:/.test(line)) log(`    ${line.trim()}`)
  }
} else {
  writeFileSync(buildPath, build, 'utf8')
  log(`  条目已指向 v${nextVersion} @ ${newSha.slice(0, 7)}`)
}

/* ------------------- 5. 重新生成索引（带官方校验器） ------------------- */

step(5, '重新生成并校验索引')
if (dryRun) {
  log('  (dry-run: 跳过生成与校验)')
} else if (ELECTRON === undefined || !existsSync(ELECTRON)) {
  fail('找不到 Electron 可执行文件（生成器要用它跑官方校验器）：用 --electron <path> 或设 DSH_ELECTRON')
} else {
  const generate = spawnSync(ELECTRON, ['build-index.mjs'], {
    cwd: INDEX_DIR,
    encoding: 'utf8',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  })
  const genOutput = `${generate.stdout ?? ''}${generate.stderr ?? ''}`
  if (generate.status !== 0) fail(`索引生成失败：\n${genOutput.split('\n').slice(-20).join('\n')}`)
  const validLine = genOutput.split('\n').find((line) => line.includes('VALID:'))
  const myLine = genOutput.split('\n').find((line) => line.includes(`${PKG_NAME}@`))
  if (validLine === undefined || myLine === undefined) fail(`索引校验输出异常：\n${genOutput.slice(-800)}`)
  log(`  ${validLine.trim()}`)
  log(`  ${myLine.trim()}`)
  if (!myLine.includes(newSha)) fail('索引里的 commit 不是本次发布的 commit，已中止（未提交索引）')
}

/* ------------------------ 6. 提交并推送索引 ------------------------ */

step(6, '提交并推送索引仓库')
const indexGit = (args) => git(args, { cwd: INDEX_DIR })
indexGit(['add', 'build-index.mjs', 'index.json'])
indexGit(['commit', '-m', `Release ${PKG_NAME} ${nextVersion}`])
if (noPush) {
  log('  (未推送) 索引改动已在本地提交')
} else {
  indexGit(['push', 'origin', 'HEAD'])
  log('  已推送索引')
}

/* ------------------------- 7. 等 Pages 生效 ------------------------- */

step(7, '等待 GitHub Pages 生效')
const indexPath = JSON.parse(readFileSync(join(INDEX_DIR, 'index.json'), 'utf8'))
const entry = indexPath.plugins.find((plugin) => plugin.name === PKG_NAME)
log(`  本地索引条目：${entry.name}@${entry.versions[0].version} @ ${entry.versions[0].source.commit.slice(0, 7)}`)
if (noPush) {
  log('  (未推送，跳过线上校验)')
} else {
  const site = 'https://caprimoon.github.io/dsh-plugin-index/index.json'
  const deadline = Date.now() + 240_000
  let live = null
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${site}?bust=${Date.now()}`)
      const body = await response.json()
      const found = body.plugins.find((plugin) => plugin.name === PKG_NAME)
      if (found !== undefined && found.versions[0].version === nextVersion) {
        live = found
        break
      }
    } catch {
      /* Pages 还在构建，等下一轮 */
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 15_000))
    log('  Pages 构建中，继续等待…')
  }
  if (live === null) {
    log('  ⚠ 4 分钟内没等到 Pages 生效。提交都已推送，构建完成后会自动更新；可稍后手动访问确认。')
  } else {
    log(`  线上已生效：${live.name}@${live.versions[0].version}（category=${live.metadata.category}）`)
  }
}

log(`\n✓ v${nextVersion} 发布完成${dryRun ? '（dry-run，未写任何东西）' : ''}`)
log(`  插件仓库：https://github.com/caprimoon/${PKG_NAME}`)
log(`  插件索引：https://caprimoon.github.io/dsh-plugin-index/`)
if (dryRun) log('  去掉 --dry-run 即可真正执行。')
