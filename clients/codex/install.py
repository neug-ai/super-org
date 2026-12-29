#!/usr/bin/env python3
"""Super Org installer for macOS and Linux. The download server fills in its public connection data."""
import errno
import getpass
import hashlib
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import warnings

DOWNLOAD = None  # filled by share.py
BASE = Path.home() / ".config" / "superorg-codex"
PLUGIN = "superorg@superorg-local"
SCRIPT = "plugins/superorg/skills/superorg-sync/scripts/superorg.py"
FILES = (
    ".agents/plugins/marketplace.json", "plugins/superorg/.codex-plugin/plugin.json",
    "plugins/superorg/hooks/hooks.json", "plugins/superorg/skills/superorg-sync/SKILL.md",
    "plugins/superorg/skills/superorg-sync/agents/openai.yaml", SCRIPT,
)


class Stop(Exception):
    pass


def step(name):
    global stage
    stage = name
    print("正在" + name + "…", flush=True)


def read_json(raw, name):
    try:
        value = json.loads(raw)
    except (ValueError, UnicodeError):
        # Some CLI wrappers print a startup warning before their JSON output.
        lines = raw.splitlines() if isinstance(raw, str) else []
        for pos, line in enumerate(lines):
            if line.lstrip().startswith("{"):
                try:
                    value = json.loads("\n".join(lines[pos:]))
                    break
                except ValueError:
                    continue
        else:
            raise Stop(name + "没有返回有效 JSON，请检查工具版本或网络响应。") from None
    if not isinstance(value, dict):
        raise Stop(name + "的返回格式异常。")
    return value


def fetch(source, activate=False):
    headers = b""
    if activate:
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            code = getpass.getpass("请输入个人一次性激活码（输入时不显示）: ").strip()
        if not re.fullmatch(r"[A-Za-z0-9_-]{43}", code):
            raise Stop("激活码格式不正确，请核对后重试。")
        headers = ("Authorization: Bearer " + code + "\n").encode("ascii")
    step("激活此设备" if activate else "下载公开插件包")
    url = "https://%s:%d/%s" % (source["host"], source["port"], "agent/v1/activate" if activate else "bundle")
    with tempfile.TemporaryDirectory() as temp:
        cert = Path(temp) / "server.crt"
        cert.write_text(source["ca"], encoding="ascii")
        # Only the public certificate is written here. The credential never goes on the command line.
        result = subprocess.run([
            "curl", "-q", "-sS", "--noproxy", "*", "--cacert", str(cert),
            "--pinnedpubkey", source["pin"], "--connect-timeout", "8", "--max-time", "20",
            "--proto", "=https", "--max-filesize", "1000000", "--header", "@-",
            *(["--data-binary", ""] if activate else []), "--write-out", "\n%{http_code}", url,
        ], input=headers, capture_output=True, timeout=25)
    if result.returncode:
        why = {7: "无法连接下载端口", 28: "下载连接超时", 35: "TLS 握手失败", 60: "下载证书校验失败，请核对系统时间",
               77: "无法读取下载证书", 90: "下载服务器公钥不匹配，请获取新安装命令"}.get(result.returncode, "下载请求失败")
        raise Stop("%s（curl %d，%s）" % (why, result.returncode, url))
    data, _, status = result.stdout.rpartition(b"\n")
    if status in (b"401", b"403", b"410"):
        raise Stop("激活码无效、已使用或已过期，请联系管理员重新签发。")
    if status != b"200":
        raise Stop("下载服务未成功响应（HTTP %s）。" % (int(status) if status.isdigit() else "未知"))
    if not activate and hashlib.sha256(data).hexdigest() != source["bundleDigest"]:
        raise Stop("安装器和插件包不是同一批发布，请重新运行原命令。")
    return read_json(data, "下载服务")


def run(*args, home=None):
    env = os.environ.copy()
    if home:
        env["HOME"] = str(home)
    result = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace",
                            timeout=60, env=env, stdin=subprocess.DEVNULL)
    if result.returncode:
        if args[0] == sys.executable:
            detail = re.search(r"API 端口 [0-9]{1,5} [^。\n]{1,64}。", result.stderr)
            if detail:
                raise Stop(detail[0])
            match = re.search(r"HTTP (\d{3})", result.stderr)
            if match:
                raise Stop("Super Org API 返回 HTTP " + match[1] + "，请核对凭证和权限。")
            fault = re.search(r"(ModuleNotFoundError|ImportError|PermissionError|FileNotFoundError|SyntaxError|TimeoutError)", result.stderr)
            if fault:
                raise Stop("Python 客户端错误 " + fault[1] + "。请确认当前 Python 环境可用。")
            raise Stop("客户端未能完成验证，请检查 Python 环境或 API 网络。")
        raise Stop("Codex 命令失败，请检查版本及插件设置。命令为 " + " ".join(map(str, args[:4])))
    return result.stdout


def check_config():
    if not BASE.exists():
        return
    if not BASE.is_dir():
        raise Stop("配置目录被同名文件占用。")
    if BASE.is_symlink() or BASE.stat().st_uid != os.getuid() or BASE.stat().st_mode & 0o077:
        raise Stop("请检查 ~/.config/superorg-codex 的所有者和权限，应仅当前用户可访问。")


MANIFEST = "plugins/superorg/.codex-plugin/plugin.json"
MARKET = "superorg-local"


def version_key(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d{1,6}\.\d{1,6}\.\d{1,6}", value):
        raise Stop("插件版本不符合要求，未覆盖本机文件。")
    return tuple(map(int, value.split(".")))


def installed(codex):
    listing = read_json(run(codex, "plugin", "list", "--marketplace", MARKET, "--json"), "Codex 已安装插件")
    return next((p for p in listing["installed"] if p["pluginId"] == PLUGIN), None)


def same_package(root, files, cached=False):
    for name, content in files.items():
        if cached and not name.startswith("plugins/superorg/"):
            continue
        target = root / (name[len("plugins/superorg/"):] if cached else name)
        if not target.is_file() or target.is_symlink() or target.read_bytes() != content.encode("utf-8"):
            return False
    return True


def replace_files(root, files, work):
    for name, content in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        if content is None:
            path.unlink(missing_ok=True)
        else:
            temp = work / "replacement"
            temp.write_bytes(content)
            os.replace(temp, path)


def refresh(codex, existing, files, work, previous, version):
    root = BASE / "marketplace"
    if previous and version_key(previous["version"]) > version_key(version):
        raise Stop("本机插件版本较高，已阻止降级。")
    if previous and not previous.get("enabled"):
        raise Stop("当前插件已停用，请先在 Codex 中启用后再升级。")
    if existing and existing.resolve() != root.resolve():
        if not same_package(existing, files):
            raise Stop("检测到自管的同名插件源。请先更新该目录的插件文件，再运行升级命令。未覆盖该目录。")
        root = existing
    if root.is_symlink():
        raise Stop("插件源路径异常。")
    cache = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex") / "plugins/cache" / MARKET / "superorg" / version
    if (previous and previous["version"] == version and same_package(root, files)
            and same_package(cache, files, cached=True)):
        print("插件文件已经是最新版本，无需重复安装。")
        return
    backup = {}
    for name in FILES:
        target = root / name
        if (target.is_symlink() or not target.resolve().is_relative_to(root.resolve())
                or (target.exists() and not target.is_file())):
            raise Stop("插件目录存在异常路径。")
        backup[name] = target.read_bytes() if target.exists() else None
    changed = not same_package(root, files)
    registered = False
    try:
        if changed:
            step("更新本地插件源")
            replace_files(root, {name: files[name].encode("utf-8") for name in FILES}, work)
        if not existing:
            run(codex, "plugin", "marketplace", "add", str(root))
            registered = True
        step("安装并核对 Codex 已加载的插件版本")
        result = read_json(run(codex, "plugin", "add", PLUGIN, "--json"), "Codex 插件安装")
        active = installed(codex)
        if (not active or not active.get("enabled") or active.get("version") != version
                or result.get("version") != version or result.get("pluginId") != PLUGIN
                or not same_package(Path(result.get("installedPath") or cache), files, cached=True)):
            raise Stop("安装后的插件版本或文件与发布包不一致。")
    except (Exception, KeyboardInterrupt) as error:
        try:
            if changed:
                replace_files(root, backup, work)
            if previous and changed:
                restored = read_json(run(codex, "plugin", "add", PLUGIN, "--json"), "旧版插件恢复")
                if restored.get("version") != previous["version"]:
                    raise Stop("恢复版本不匹配。")
            elif registered:
                run(codex, "plugin", "marketplace", "remove", MARKET)
        except (Exception, KeyboardInterrupt):
            raise Stop("升级失败，未能确认旧版本已恢复。账号配置未动，请重试 --update。") from error
        raise


def save_distribution(source, work):
    # Only public, pinned distribution metadata. No API URL, bearer or activation code.
    metadata = {key: source[key] for key in ("host", "port", "ca", "pin")}
    path = work / "distribution.json"
    path.write_text(json.dumps(metadata), encoding="utf-8")
    path.chmod(0o600)
    os.replace(path, BASE / path.name)


def install(codex, bundle, check=False, switch=False, update=False, versions=False):
    step("检查插件版本")
    check_config()
    files = bundle["files"]
    if set(files) != set(FILES) or not all(isinstance(v, str) for v in files.values()):
        raise Stop("插件文件不完整或版本不匹配。")
    manifest = read_json(files[MANIFEST], "插件清单")
    version = manifest["version"]
    version_key(version)
    if manifest.get("name") != "superorg":
        raise Stop("插件名称不匹配。")
    result = read_json(run(codex, "plugin", "marketplace", "list", "--json"), "Codex 插件源")
    markets = result.get("marketplaces")
    if not isinstance(markets, list):
        raise Stop("无法识别当前 Codex 的插件源列表，请检查 codex --version。")
    existing = next((Path(m["root"]) for m in markets if m.get("name") == MARKET), None)
    previous = installed(codex) if existing else None
    print("Super Org 当前版本 %s，发布版本 %s。" % (previous["version"] if previous else "未安装", version))
    if versions:
        return
    profile = BASE / "connection.json"
    if profile.is_symlink():
        raise Stop("本地配置路径异常，请先核对。")
    configured = profile.exists()
    if check and not configured:
        print("分发服务可用，本机尚未激活。未消耗激活码。")
        return
    if not check:
        BASE.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=None if check else BASE) as tmp:
        work = Path(tmp)
        if not check:
            refresh(codex, existing, files, work, previous, version)
            save_distribution(DOWNLOAD, work)
            print("已确认 Super Org %s 已启用。" % version)
            if update or (configured and not switch):
                print("本次仅更新插件，未验证或切换账号，未修改自动同步设置。")
                if configured:
                    print("如原来使用共享账号，本次仍保留该身份。拿到个人激活码后，在原安装命令末尾追加 --switch 切换。")
                else:
                    print("本机尚未绑定账号。取得激活码后运行普通安装命令。")
                print("请新开 Codex 会话。以后可直接说“检查 Super Org 插件更新”或“升级 Super Org 插件”。")
                return
        meta = read_json(bundle["access"]["api.json"], "服务配置")
        previous = read_json(profile.read_bytes(), "本机配置") if configured else None
        if previous and previous["baseUrl"] != meta["baseUrl"] and not switch:
            raise Stop("已连接其他地址，原配置已保留。明确切换时请追加 --switch。")
        pending_activation = BASE / "activation-pending.json"
        if pending_activation.is_symlink():
            raise Stop("本地激活配置异常。")
        staged = work / "marketplace"
        (staged / SCRIPT).parent.mkdir(parents=True)
        (staged / SCRIPT).write_text(files[SCRIPT], encoding="utf-8")
        if previous and not switch:
            device = previous
        elif pending_activation.exists():
            device = read_json(pending_activation.read_bytes(), "未完成的激活")
            if device.get("baseUrl") != meta["baseUrl"]:
                raise Stop("另一个地址的激活尚未完成。")
        else:
            device = fetch(DOWNLOAD, activate=True)
            device["baseUrl"] = meta["baseUrl"]
            with pending_activation.open("x") as save:
                json.dump(device, save)
        meta["expiresAt"] = device["expiresAt"]
        (work / "api.json").write_text(json.dumps(meta))
        (work / "super-org.crt").write_text(bundle["access"]["super-org.crt"])
        (work / "token").write_text(device["token"])
        step("通过 HTTPS 验证个人身份")
        client = (sys.executable, "-I", "-B", str(staged / SCRIPT))
        def verify():
            return read_json(run(*client, "connect", str(work / "api.json"), home=work), "个人身份")
        try:
            me = verify()
        except Stop as error:
            if not re.search(r"curl (7|28|35|52|55|56)）|连接超时", str(error)):
                raise
            step("使用下载端口验证个人身份")
            meta["transportPort"] = DOWNLOAD["port"]
            (work / "api.json").write_text(json.dumps(meta))
            me = verify()
        pending = work / ".config/superorg-codex/connection.json"
        new = json.loads(pending.read_bytes())
        if new["agentId"] != device["agentId"]:
            raise Stop("激活身份与服务端不一致，未替换原有配置。")
        step("查询本人任务")
        tasks = read_json(run(*client, "tasks", home=work), "任务接口")["projects"]
        if check:
            print("诊断通过，身份为 %s。未写入配置。" % me["memberName"])
            return
        step("保存本机连接配置")
        if switch:
            modes = work / "workspaces.json"
            modes.write_text("{}")
            os.replace(modes, BASE / "workspaces.json")
        os.replace(pending, profile)
        if switch or not previous:
            pending_activation.unlink(missing_ok=True)
    print("已连接 Super Org，身份为 %s，共查到 %d 项任务。" %
          (me["memberName"], sum(len(p["tasks"]) for p in tasks)))
    if "tasks:manage" not in me["scopes"]:
        print("本机仍为原有进度账号。如需切换个人身份，请在安装命令末尾追加 --switch。")
    print("新开 Codex 会话后可说「查询我的 Super Org 任务」。")
    print("手动同步已可用。需要主动建议时，在 /hooks → UserPromptSubmit 中审查并信任「Super Org 进度同步」，再为工作目录开启建议模式。")


def main():
    os.umask(0o077)
    if not DOWNLOAD:
        raise Stop("请在分发机器运行 share.py，并使用它生成的安装命令。")
    if sys.version_info < (3, 9):
        raise Stop("需要 Python 3.9 或更新版本。")
    codex = shutil.which("codex")
    if not codex:
        for app in ("ChatGPT", "Codex"):
            path = Path("/Applications") / (app + ".app") / "Contents/Resources/codex-cli/bin/codex"
            if os.access(path, os.X_OK):
                codex = str(path)
                break
    if not codex:
        raise Stop("未找到 Codex，请先安装 Codex CLI 或桌面应用。")
    if sys.argv[1:] not in ([], ["--check"], ["--switch"], ["--update"], ["--check-update"]):
        raise Stop("支持 --update、--check-update、--check 或 --switch。")
    step("检查 Codex 插件支持")
    run(codex, "plugin", "add", "--help")
    bundle = fetch(DOWNLOAD)
    if "--check" in sys.argv or "--check-update" in sys.argv:
        return install(codex, bundle, check="--check" in sys.argv, versions="--check-update" in sys.argv)
    BASE.mkdir(mode=0o700, parents=True, exist_ok=True)
    check_config()
    # Never run two installers against the same marketplace or redeem two codes at once.
    with os.fdopen(os.open(BASE / "installer.lock", os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600), "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Stop("另一个 Super Org 安装器正在运行，请等待它完成。") from None
        install(codex, bundle, switch="--switch" in sys.argv, update="--update" in sys.argv)


def describe(error):
    if isinstance(error, Stop):
        return str(error)
    if isinstance(error, (EOFError, getpass.GetPassWarning, KeyboardInterrupt)):
        return "请在交互式终端执行安装命令，输入一次性激活码。"
    if isinstance(error, subprocess.TimeoutExpired):
        return "外部命令执行超时。"
    if isinstance(error, OSError):
        info = {errno.ENOSPC: "磁盘空间不足", errno.EACCES: "当前用户没有访问权限", errno.EPERM: "系统阻止了访问",
                errno.EROFS: "文件系统只读", errno.ENOENT: "找不到需要的文件或命令"}.get(error.errno, type(error).__name__)
        return "%s（系统错误 %s）。" % (info, error.errno)
    if isinstance(error, json.JSONDecodeError):
        return "JSON 解析失败（第 %d 行，第 %d 列）。" % (error.lineno, error.colno)
    return type(error).__name__ + "，请提供这一行诊断信息，不要提供口令或 token。"


if __name__ == "__main__":
    stage = "启动安装器"
    try:
        main()
    except (Exception, KeyboardInterrupt) as error:
        sys.exit("【" + stage + "】" + describe(error))
