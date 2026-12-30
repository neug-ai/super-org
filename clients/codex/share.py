#!/usr/bin/env python3
"""Temporary, allowlisted HTTPS distribution server. Does not serve directories."""
import argparse
import base64
from datetime import datetime, timezone
import hashlib
import http.client
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import json
import os
from pathlib import Path
import ssl
import subprocess
import sys
import time
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from install import FILES

PRIVATE = ROOT / ".share"


def public_pin(cert):
    public = subprocess.check_output(["openssl", "x509", "-in", str(cert), "-pubkey", "-noout"])
    der = subprocess.check_output(["openssl", "pkey", "-pubin", "-outform", "DER"], input=public)
    return "sha256//" + base64.b64encode(hashlib.sha256(der).digest()).decode()


def prepare(access, port):
    meta = json.loads((access / "api.json").read_bytes())
    url = urlsplit(meta["baseUrl"])
    host = str(ipaddress.IPv4Address(url.hostname))
    if url.scheme != "https" or url.path.rstrip("/") != "/agent/v1" or url.username is not None:
        raise SystemExit("请核对接入包服务地址。")
    if meta["caFile"] != "super-org.crt" or meta["tokenFile"] != "token":
        raise SystemExit("请核对证书及凭证文件名。")
    expires = datetime.fromisoformat(meta["expiresAt"].replace("Z", "+00:00")).timestamp()
    if expires <= time.time():
        raise SystemExit("凭证已到期。")
    cert = access / "super-org.crt"
    public = {"host": host, "port": port, "ca": cert.read_text(), "pin": public_pin(cert)}
    source = (ROOT / "install.py").read_text()
    marker = "DOWNLOAD = None  # filled by share.py"
    if source.count(marker) != 1:
        raise SystemExit("安装脚本版本不匹配。")
    # This bundle is public. A personal token is issued only by the member API.
    meta = dict(baseUrl=meta["baseUrl"], caFile="super-org.crt", tokenFile="token", publicKeyPin=public["pin"])
    bundle = json.dumps({
        "files": {n: (ROOT / n).read_text(encoding="utf-8") for n in FILES},
        "access": {"api.json": json.dumps(meta), "super-org.crt": public["ca"]},
    }, ensure_ascii=False).encode()
    public["bundleDigest"] = hashlib.sha256(bundle).hexdigest()
    installer = source.replace(marker, "DOWNLOAD = " + repr(public)).encode()
    command = ("curl -q -fsSk --noproxy '*' --pinnedpubkey '" + public["pin"] +
               "' https://" + host + ":" + str(port) + "/install.py | python3 -I -B -")
    return host, expires, installer, bundle, command


class Server(ThreadingHTTPServer):
    def get_request(self):
        conn, peer = super().get_request()
        conn.settimeout(10)
        return conn, peer

    def handle_error(self, request, client_address):
        # Drop malformed TLS, disconnects and client timeouts without logging request data.
        pass


class Download(BaseHTTPRequestHandler):
    def setup(self):
        self.request = self.server.tls.wrap_socket(self.request, server_side=True)
        super().setup()

    def finish(self):
        try:
            super().finish()
        finally:
            self.request.close()

    def log_message(self, *args):
        pass

    def reply(self, status, body=b"", mime="text/plain"):
        if self.path in ("/install.py", "/bundle"):
            print(time.strftime("%Y-%m-%d %H:%M:%S"), self.path, status, flush=True)
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def api(self):
        # Temporary compatibility route for clients that can only reach the download port.
        # Forward fixed operations only. The upstream validates per-device credentials.
        if time.time() >= self.server.expires:
            return self.reply(410)
        post = self.command == "POST"
        project = r"(?:projects/[A-Za-z0-9_-]{1,128}/)?"
        allowed = (rf"/agent/v1/(?:projects|{project}messages|activate|devices/revoke)" if post else
                   rf"/agent/v1/(?:me|overview|tasks|(?:operations|files)/[a-f0-9-]{{36}}|{project}inbox\?after=[0-9]{{1,16}})")
        if not re.fullmatch(allowed, self.path):
            return self.reply(404)
        auth = self.headers.get("Authorization", "")
        if not re.fullmatch(r"Bearer [A-Za-z0-9_-]{43}", auth):
            return self.reply(401)
        headers = {"Authorization": auth}
        data = None
        if post and self.path in ("/agent/v1/activate", "/agent/v1/devices/revoke"):
            if self.headers.get("Transfer-Encoding") or self.headers.get("Content-Length", "0") not in ("0", "2"):
                return self.reply(400)
            if self.headers.get("Content-Length") == "2" and self.rfile.read(2) != b"{}":
                return self.reply(400)
            data = b""
        elif post:
            size = self.headers.get("Content-Length", "")
            key = self.headers.get("Idempotency-Key", "")
            if (self.headers.get("Transfer-Encoding") or not re.fullmatch(r"[0-9]{1,8}", size)
                    or not 0 < int(size) <= (16384 if self.path == "/agent/v1/projects" else 12 * 1024 * 1024)
                    or not re.fullmatch(r"[a-f0-9-]{36}", key)
                    or self.headers.get_content_type() != "application/json"):
                return self.reply(400)
            data = self.rfile.read(int(size))
            if len(data) != int(size):
                return self.reply(400)
            headers.update({"Content-Type": "application/json", "Idempotency-Key": key})
        conn = http.client.HTTPSConnection(self.server.server_address[0], self.server.api_port,
                                           context=self.server.api_context, timeout=10)
        try:
            conn.request(self.command, self.path, body=data, headers=headers)
            result = conn.getresponse()
            self.reply(result.status, result.read(12 * 1024 * 1024 if self.path.startswith("/agent/v1/files/") else 2_000_000), "application/json")
        except (OSError, http.client.HTTPException):
            self.reply(502)
        finally:
            conn.close()

    def do_POST(self):
        self.api()

    def do_GET(self):
        if self.path.startswith("/agent/v1/"):
            return self.api()
        if time.time() >= self.server.expires:
            return self.reply(410)
        if self.path == "/version.json":
            return self.reply(200, self.server.release, "application/json")
        if self.path == "/install.py":
            return self.reply(200, self.server.installer, "text/x-python; charset=utf-8")
        if self.path != "/bundle":
            return self.reply(404)
        self.reply(200, self.server.bundle, "application/json")


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--access", type=Path, required=True, help="Directory of the approved temporary test bundle")
    parser.add_argument("--key", type=Path, required=True, help="TLS key matching the API certificate")
    parser.add_argument("--port", type=int, default=8000)
    args = parser.parse_args()
    PRIVATE.mkdir(mode=0o700, exist_ok=True)
    if PRIVATE.is_symlink() or PRIVATE.stat().st_mode & 0o077 or PRIVATE.stat().st_uid != os.getuid():
        raise SystemExit("请核对 .share 目录所有者与权限。")
    host, expires, installer, bundle, command = prepare(args.access, args.port)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.minimum_version = ssl.TLSVersion.TLSv1_2
    tls.load_cert_chain(args.access / "super-org.crt", args.key)
    with Server((host, args.port), Download) as server:
        access = json.loads(bundle)["access"]
        server.api_port = urlsplit(json.loads(access["api.json"])["baseUrl"]).port or 443
        if server.api_port == args.port:
            raise SystemExit("下载端口不能与 API 端口相同。")
        server.api_context = ssl.create_default_context(cadata=access["super-org.crt"])
        server.tls = tls
        manifest = json.loads(json.loads(bundle)["files"]["plugins/superorg/.codex-plugin/plugin.json"])
        server.release = json.dumps({k: manifest[k] for k in ("name", "version")}).encode()
        server.installer = installer
        server.bundle = bundle
        server.expires = expires
        server.timeout = 1
        local_time = datetime.fromtimestamp(expires, timezone.utc).astimezone().strftime("%Y-%m-%d %H:%M %Z")
        (ROOT / "安装命令.txt").write_text(command + "\n")
        (ROOT / "升级命令.txt").write_text(command + " --update\n")
        print("Super Org 联调安装服务已启动。有效期至", local_time, flush=True)
        print("安装包仅含公开配置。每台设备请单独签发一次性激活码。", flush=True)
        while time.time() < expires:
            server.handle_request()


if __name__ == "__main__":
    main()
