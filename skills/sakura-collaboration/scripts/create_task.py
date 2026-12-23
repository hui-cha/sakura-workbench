#!/usr/bin/env python3
"""Create a pending collaboration task through the local Sakura Workbench."""

import argparse
import json
from pathlib import Path
import sys
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
import uuid


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def task_input(data):
    if not isinstance(data, dict) or data.keys() - {"goal", "acceptance", "background", "directories"}:
        raise ValueError("输入须为 JSON 对象，只允许 goal、acceptance、background、directories")

    payload = {}
    for key in ("goal", "acceptance", "background"):
        text = data.get(key, "")
        if not isinstance(text, str) or len(text.encode("utf-8")) > 6000:
            raise ValueError(f"{key} 须为字符串，且最多 6000 个 UTF-8 字节")
        if key != "background" and not text.strip():
            raise ValueError(f"{key} 不能为空")
        payload[key] = text.strip()

    directories = data.get("directories", [])
    if not isinstance(directories, list) or len(directories) > 12:
        raise ValueError("directories 须为数组，最多 12 个路径")
    paths = []
    for directory in directories:
        if not isinstance(directory, str) or not Path(directory).is_absolute() or not Path(directory).is_dir():
            raise ValueError(f"关联目录须为已存在的本地绝对路径：{directory!r}")
        paths.append(str(Path(directory).resolve()))
    payload["directories"] = list(dict.fromkeys(paths))
    key = json.dumps(payload, sort_keys=True, ensure_ascii=False)
    payload["id"] = "collab_" + uuid.uuid5(uuid.NAMESPACE_URL, "sakura-collaboration:" + key).hex
    return payload


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="只校验输入，不建单")
    parser.add_argument("--port", type=int, default=8787, help="本地工作台端口，默认 8787")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("端口须为 1–65535")

    origin = f"http://sakura-board.localhost:{args.port}"
    try:
        payload = task_input(json.load(sys.stdin))
        result = {"id": payload["id"], "goal": payload["goal"], "workbench": origin + "/"}
        if args.check:
            result["checked"] = True
        else:
            request = Request(
                origin + "/api/collaboration",
                data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                headers={"Content-Type": "application/json", "Origin": origin},
                method="POST",
            )
            with build_opener(ProxyHandler({}), NoRedirect()).open(request, timeout=10) as response:
                task = json.load(response)
            if task.get("input", {}).get("id") != payload["id"]:
                raise ValueError("工作台返回的任务 ID 与请求不符")
            result.update(approved=task.get("approved"), paused=task.get("paused"))
        print(json.dumps(result, ensure_ascii=False))
    except HTTPError as exc:
        detail = exc.read(2048).decode("utf-8", "replace").strip()
        print(f"工作台拒绝创建协作任务（HTTP {exc.code}）：{detail or exc.reason}", file=sys.stderr)
        return 1
    except (URLError, OSError, ValueError) as exc:
        print(f"未能确认协作任务：{exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
