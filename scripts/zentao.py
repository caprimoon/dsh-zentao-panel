#!/usr/bin/env python3
"""禅道命令行取数（纯 HTTP，不依赖浏览器 / DSH / 插件）。

用法：
    python scripts/zentao.py list                 # 未完成任务 + 未关闭 Bug（自动翻页取全）
    python scripts/zentao.py list --json          # 同上，输出原始 JSON
    python scripts/zentao.py show task 2563       # 任务详情
    python scripts/zentao.py show bug 1717        # Bug 详情
    python scripts/zentao.py whoami

配置来源（按优先级）：
    1. 环境变量 ZENTAO_BASE_URL / ZENTAO_ACCOUNT / ZENTAO_PASSWORD
    2. ~/.dsh/.zentao-panel/settings.json 里的 baseUrl / account / password
    3. ~/.dsh/.credentials.yaml 的 ZENTAO_PASSWORD（只取这一行，不解析整个 YAML）

只读，不写任何禅道数据。仅用标准库。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from http.cookiejar import CookieJar
from pathlib import Path

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"
)
PAGE_SIZE = 100  # 一次拉满一页；禅道分页只认 path-info 段
MAX_PAGES = 50
TASK_OPEN = {"wait", "doing", "pause"}
BUG_OPEN = {"active", "resolved"}


# --------------------------------------------------------------------------- 配置


def _settings_file() -> Path:
    profile = os.environ.get("DSH_PROFILE_DIR") or str(Path.home() / ".dsh")
    return Path(profile) / ".zentao-panel" / "settings.json"


def _credential_password() -> str:
    home = Path(os.environ.get("DSH_PROFILE_DIR") or str(Path.home() / ".dsh"))
    path = home / ".credentials.yaml"
    if not path.is_file():
        return ""
    for line in path.read_text(encoding="utf-8").splitlines():
        match = re.match(r"\s*ZENTAO_PASSWORD:\s*(.+?)\s*$", line)
        if match:
            return match.group(1).strip().strip("'\"")
    return ""


def load_config() -> tuple[str, str, str]:
    base = os.environ.get("ZENTAO_BASE_URL", "")
    account = os.environ.get("ZENTAO_ACCOUNT", "")
    password = os.environ.get("ZENTAO_PASSWORD", "")
    path = _settings_file()
    if path.is_file():
        data = json.loads(path.read_text(encoding="utf-8"))
        base = base or str(data.get("baseUrl") or "")
        account = account or str(data.get("account") or "")
        password = password or str(data.get("password") or "")
    if not password:
        password = _credential_password()
    if not base or not account or not password:
        raise SystemExit(
            "缺少配置：请设 ZENTAO_BASE_URL / ZENTAO_ACCOUNT / ZENTAO_PASSWORD，"
            f"或在 {path} 里填地址、账号、密码。"
        )
    return base.rstrip("/"), account, password


# --------------------------------------------------------------------------- 会话


class ZenTao:
    def __init__(self, base: str):
        self.base = base
        self.jar = CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def request(self, path: str, data: dict[str, str] | None = None) -> str:
        body = None
        headers = {
            "User-Agent": UA,
            "Referer": self.base + "/",
            "X-Requested-With": "XMLHttpRequest",
        }
        if data is not None:
            body = urllib.parse.urlencode(data).encode()
            headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8"
        req = urllib.request.Request(self.base + path, data=body, headers=headers)
        try:
            with self.opener.open(req, timeout=20) as response:
                return response.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as error:  # 4xx 也把正文带回去，禅道用它报错
            return error.read().decode("utf-8", "replace")

    def login(self, account: str, password: str) -> None:
        rand = self.request("/user-refreshRandom.html").strip().strip('"\'')
        if not rand or any(ch in rand for ch in "<>{}"):
            raise SystemExit("拿不到登录随机数，地址可能不是禅道站点")
        digest = hashlib.md5((hashlib.md5(password.encode()).hexdigest() + rand).encode()).hexdigest()
        text = self.request(
            "/user-login.html",
            {
                "account": account,
                "password": digest,
                "passwordStrength": "2",
                "verifyRand": rand,
                "keepLogin": "1",
                "referer": "/zentao/",
                "captcha": "",
            },
        )
        try:
            payload = json.loads(text)
        except json.JSONDecodeError:
            raise SystemExit(f"登录响应不是 JSON（前 200 字）：{text[:200]}")
        if payload.get("result") != "success":
            raise SystemExit(f"登录失败：{payload.get('message') or '账号或密码不正确'}")

    def json_page(self, path: str) -> dict:
        """禅道的 .json 视图是「外层 JSON 里塞了一段字符串形式的 JSON」。"""
        text = self.request(path)
        try:
            outer = json.loads(text)
        except json.JSONDecodeError:
            raise SystemExit(f"接口没有返回 JSON（可能掉登录）：{path}")
        if outer.get("status") != "success" or not isinstance(outer.get("data"), str):
            raise SystemExit(f"接口返回异常：{path} -> {str(outer)[:200]}")
        return json.loads(outer["data"])


# --------------------------------------------------------------------------- 取数


def collect(zen: ZenTao, module: str) -> tuple[list[dict], dict]:
    key = "tasks" if module == "task" else "bugs"
    rows: list[dict] = []
    seen: set[str] = set()
    todo: dict = {}
    expected = 0
    page, page_total = 1, 1
    while page <= page_total and page <= MAX_PAGES:
        # `param` is the second positional path-info argument.  Keeping the
        # explicit 0 is required by some ZenTao versions for the Bug list.
        path = f"/my-work-{module}-assignedTo-0-id_desc-0-{PAGE_SIZE}-{page}.json"
        data = zen.json_page(path)
        batch = data.get(key) or []
        added = 0
        for row in batch:
            if not isinstance(row, dict) or row.get("id") is None:
                continue
            rid = str(row["id"])
            if rid in seen:
                continue
            seen.add(rid)
            rows.append(row)
            added += 1
        todo = todo or (data.get("todoCount") or {})
        pager = data.get("pager") or {}
        expected = max(expected, int(pager.get("recTotal") or 0))
        page_total = max(page_total, int(pager.get("pageTotal") or 1))
        if added == 0:
            break
        page += 1
    return rows, {"todo": todo, "expected": expected or len(rows)}


def open_tasks(zen: ZenTao) -> tuple[list[dict], list[dict], dict]:
    tasks, task_meta = collect(zen, "task")
    bugs, bug_meta = collect(zen, "bug")
    tasks = [r for r in tasks if str(r.get("deleted")) != "1" and str(r.get("status")) in TASK_OPEN]
    bugs = [r for r in bugs if str(r.get("deleted")) != "1" and str(r.get("status")) in BUG_OPEN]
    return tasks, bugs, {"tasks": task_meta, "bugs": bug_meta}


def strip_tags(value: object) -> str:
    text = str(value or "")
    text = re.sub(r"<br\s*/?>", "\n", text, flags=re.I)
    text = re.sub(r"</(p|div|li|tr|h\d)>", "\n", text, flags=re.I)
    text = re.sub(r"<[^>]*>", "", text)
    for raw, repl in (("&nbsp;", " "), ("&lt;", "<"), ("&gt;", ">"), ("&amp;", "&"), ("&quot;", '"')):
        text = text.replace(raw, repl)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


# --------------------------------------------------------------------------- 输出


def cmd_list(args: argparse.Namespace) -> None:
    base, account, password = load_config()
    zen = ZenTao(base)
    zen.login(account, password)
    tasks, bugs, meta = open_tasks(zen)
    if args.json:
        print(json.dumps({"tasks": tasks, "bugs": bugs, "pager": meta}, ensure_ascii=False, indent=2))
        return
    wait = sum(1 for r in tasks if r.get("status") == "wait")
    doing = sum(1 for r in tasks if r.get("status") == "doing")
    active = sum(1 for r in bugs if r.get("status") == "active")
    resolved = sum(1 for r in bugs if r.get("status") == "resolved")
    print(f"禅道 {base} · {account}")
    print(f"任务 {len(tasks)}（未开始 {wait} / 进行中 {doing} / 已暂停 {len(tasks) - wait - doing}）"
          f" · Bug {len(bugs)}（激活 {active} / 已解决未关闭 {resolved}）")
    if meta["tasks"]["expected"] != len(tasks):
        print(f"！禅道报 {meta['tasks']['expected']} 条任务，只取到 {len(tasks)} 条（分页或权限问题）")
    print()
    print(f"{'ID':<7}{'状态':<6}{'P':<4}{'剩余':<7}{'指派':<12}任务")
    for row in tasks:
        print(f"{row.get('id'):<7}{row.get('status'):<6}P{row.get('pri') or '-':<3}"
              f"{str(row.get('left') or 0) + 'h':<7}{str(row.get('assignedTo') or '-'):<12}{row.get('name')}")
    if bugs:
        print()
        print(f"{'ID':<7}{'状态':<10}{'S':<4}Bug")
        for row in bugs:
            print(f"{row.get('id'):<7}{row.get('status'):<10}S{row.get('severity') or '-':<3}{row.get('title')}")


def cmd_show(args: argparse.Namespace) -> None:
    base, account, password = load_config()
    zen = ZenTao(base)
    zen.login(account, password)
    path = f"/{'bug' if args.type == 'bug' else 'task'}-view-{args.id}.json"
    data = zen.json_page(path)
    if args.json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return
    users = data.get("users") or {}
    actions = data.get("actions") or {}
    if args.type == "bug":
        bug = data.get("bug") or {}
        print(f"Bug #{bug.get('id')} {bug.get('title')}")
        print(f"状态 {bug.get('status')} · 严重度 S{bug.get('severity')} · 优先级 P{bug.get('pri')} "
              f"· 指派 {users.get(bug.get('assignedTo'), bug.get('assignedTo'))}")
        print(f"创建 {users.get(bug.get('openedBy'), bug.get('openedBy'))} {bug.get('openedDate')}")
        print()
        print(strip_tags(bug.get("steps"))[:4000])
    else:
        task = data.get("task") or {}
        # task-view.json 里没有 projectName/executionName，执行对象才是带名字的
        execution = data.get("execution") or {}
        print(f"任务 #{task.get('id')} {task.get('name')}")
        print(f"状态 {task.get('status')} · 优先级 P{task.get('pri')} · 模式 {task.get('mode')} "
              f"· 指派 {users.get(task.get('assignedTo'), task.get('assignedTo') or '多人任务')}")
        print(f"执行 {task.get('executionName') or execution.get('name') or '—'} "
              f"· 预计 {task.get('estimate')}h 已用 {task.get('consumed')}h 剩余 {task.get('left')}h")
        print()
        print(strip_tags(task.get("desc"))[:4000])
        files = task.get("files") or []
        if isinstance(files, list) and files:
            print()
            print("附件：" + "、".join(
                str(f.get("title") or f.get("name") or "?") for f in files if isinstance(f, dict)
            ))
        team = task.get("team") or []
        if isinstance(team, list) and team:
            print()
            print("团队：" + "、".join(
                f"{users.get(m.get('account'), m.get('account'))}({m.get('status')}, 剩 {m.get('left')}h)"
                for m in team if isinstance(m, dict)
            ))
    items = list(actions.values()) if isinstance(actions, dict) else []
    items.sort(key=lambda a: str(a.get("date") or ""), reverse=True)
    if items:
        print()
        print("最近动态：")
        for item in items[:8]:
            comment = strip_tags(item.get("comment"))[:120]
            print(f"  {item.get('date')} {item.get('actor')} {item.get('action')} {comment}".rstrip())


def cmd_whoami(_: argparse.Namespace) -> None:
    base, account, password = load_config()
    zen = ZenTao(base)
    zen.login(account, password)
    print(f"已登录：{account} @ {base}（密码来源可用，会话 cookie 数 {len(zen.jar)}）")


def main() -> None:
    parser = argparse.ArgumentParser(description="禅道只读取数（纯 HTTP）")
    sub = parser.add_subparsers(dest="command", required=True)

    listing = sub.add_parser("list", help="未完成任务 + 未关闭 Bug")
    listing.add_argument("--json", action="store_true", help="输出原始 JSON")
    listing.set_defaults(func=cmd_list)

    show = sub.add_parser("show", help="单据详情")
    show.add_argument("type", choices=["task", "bug"])
    show.add_argument("id")
    show.add_argument("--json", action="store_true", help="输出原始 JSON")
    show.set_defaults(func=cmd_show)

    who = sub.add_parser("whoami", help="验证登录")
    who.set_defaults(func=cmd_whoami)

    args = parser.parse_args()
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")  # Windows 控制台默认 GBK，中文会炸
    args.func(args)


if __name__ == "__main__":
    main()
