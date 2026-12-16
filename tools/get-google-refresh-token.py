#!/usr/bin/env python3
"""在本機取得 Google Drive refresh token，供 Obsidian 同步外掛使用。

只用 Python 標準函式庫。Client Secret 以隱藏輸入讀取，不寫入任何檔案；
refresh token 只顯示在這個終端機視窗，不寫入檔案、不送到 Google 以外的
任何地方。授權走 Desktop app 的 loopback redirect + PKCE。

用法（Windows 爪爪）：
    py tools\\get-google-refresh-token.py
"""

from __future__ import annotations

import base64
import getpass
import json
import pathlib
import sys as _sys
import hashlib
import json
import pathlib
import secrets
import sys
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, HTTPServer

AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
SCOPE = "https://www.googleapis.com/auth/drive.file"
TIMEOUT_SECONDS = 300


def pkce_pair() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(64)
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return verifier, challenge


def build_auth_url(client_id: str, redirect_uri: str, state: str, challenge: str) -> str:
    params = {
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": SCOPE,
        "access_type": "offline",
        "prompt": "consent",
        "state": state,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
    }
    return AUTH_URL + "?" + urllib.parse.urlencode(params)


def parse_callback(path: str, expected_state: str) -> str:
    query = urllib.parse.parse_qs(urllib.parse.urlparse(path).query)
    if query.get("state", [""])[0] != expected_state:
        raise ValueError("state 不符，已中止（可能是別的授權請求）")
    if "error" in query:
        raise ValueError(f"Google 回傳錯誤：{query['error'][0]}")
    code = query.get("code", [""])[0]
    if not code:
        raise ValueError("回呼裡沒有授權碼")
    return code


def exchange_code(
    code: str,
    client_id: str,
    client_secret: str,
    redirect_uri: str,
    verifier: str,
    token_url: str = TOKEN_URL,
) -> dict:
    body = urllib.parse.urlencode(
        {
            "code": code,
            "client_id": client_id,
            "client_secret": client_secret,
            "redirect_uri": redirect_uri,
            "grant_type": "authorization_code",
            "code_verifier": verifier,
        }
    ).encode("ascii")
    request = urllib.request.Request(
        token_url,
        data=body,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")
        raise RuntimeError(f"換 token 失敗（HTTP {exc.code}）：{detail}") from exc


class CallbackHandler(BaseHTTPRequestHandler):
    result_path: str | None = None

    def do_GET(self) -> None:  # noqa: N802 - http.server 命名
        type(self).result_path = self.path
        body = (
            "<!doctype html><meta charset='utf-8'>"
            "<title>授權完成</title>"
            "<p>授權完成，請回到終端機視窗複製 refresh token，"
            "然後可以關閉這個分頁。</p>"
        ).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args: object) -> None:
        pass  # 不要把含授權碼的 URL 印到終端機


def wait_for_callback(server: HTTPServer) -> str:
    server.timeout = TIMEOUT_SECONDS
    CallbackHandler.result_path = None
    while CallbackHandler.result_path is None:
        server.handle_request()
        if CallbackHandler.result_path is None:
            raise TimeoutError("等授權回呼逾時（5 分鐘），請重新執行")
    return CallbackHandler.result_path


def main() -> int:
    print("Google Drive refresh token 取得工具（只在本機執行）")
    print("先確認：OAuth 用戶端類型是 Desktop app、app 已發布（In production）。\n")
    if len(_sys.argv) > 1:
        data = json.loads(pathlib.Path(_sys.argv[1]).read_text(encoding="utf-8"))
        cred = data.get("installed") or data.get("web") or data
        client_id = cred["client_id"].strip()
        client_secret = cred["client_secret"].strip()
        print("已從憑證 JSON 讀取 Client ID / Secret（不顯示）。")
    else:
        client_id = input("Client ID: ").strip()
        client_secret = getpass.getpass("Client Secret（輸入時不顯示）: ").strip()
    if not client_id or not client_secret:
        print("Client ID / Secret 不能是空的。", file=sys.stderr)
        return 2

    verifier, challenge = pkce_pair()
    state = secrets.token_urlsafe(32)
    server = HTTPServer(("127.0.0.1", 0), CallbackHandler)
    redirect_uri = f"http://127.0.0.1:{server.server_address[1]}"
    auth_url = build_auth_url(client_id, redirect_uri, state, challenge)

    print("\n即將開啟瀏覽器，請用你的 Google 帳號登入並按同意。")
    print("如果瀏覽器沒自動開啟，把下面這條網址貼到瀏覽器：")
    print(auth_url)
    webbrowser.open(auth_url)

    try:
        code = parse_callback(wait_for_callback(server), state)
    finally:
        server.server_close()

    tokens = exchange_code(code, client_id, client_secret, redirect_uri, verifier)
    refresh_token = tokens.get("refresh_token", "")
    if not refresh_token:
        print(
            "\nGoogle 沒有回 refresh token。常見原因：這個帳號先前已授權過，"
            "請到 Google 帳號的「第三方存取權」移除這個 app 後重新執行。",
            file=sys.stderr,
        )
        return 1

    print("\nrefresh token（只顯示這一次，請直接複製到外掛設定頁，不要貼到聊天裡）：")
    print(refresh_token)
    print("\n填完後關閉這個視窗即可。Client ID / Secret 也一起填進外掛設定。")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (ValueError, RuntimeError, TimeoutError) as exc:
        print(f"\n失敗：{exc}", file=sys.stderr)
        raise SystemExit(1) from exc
    except KeyboardInterrupt:
        print("\n已取消。", file=sys.stderr)
        raise SystemExit(130) from None
