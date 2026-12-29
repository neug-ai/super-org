"""Local-only credential administration. No bearer secret is printed or saved in grants.json."""
import argparse
import datetime as dt
import fcntl
import hashlib
import hmac
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import secrets
import tempfile
import uuid


@contextmanager
def registry(directory):
    if (not directory.is_absolute() or directory.is_symlink() or directory.stat().st_mode & 0o077
            or directory.stat().st_uid != os.getuid()):
        raise PermissionError("Expected private member directory")
    path = directory / "grants.json"
    with (directory / "grants.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if path.exists() and (path.is_symlink() or path.stat().st_mode & 0o077 or path.stat().st_uid != os.getuid()):
            raise PermissionError("Expected private member registry")
        entries = json.loads(path.read_text()) if path.exists() else []
        original = json.dumps(entries)
        yield entries
        if original != json.dumps(entries):
            with tempfile.NamedTemporaryFile("w", dir=directory, delete=False) as temp:
                json.dump(entries, temp)
                temp.flush()
                os.fsync(temp.fileno())
            os.replace(temp.name, path)


def exchange(directory, secret, revoke=False):
    # Pending grants and active tokens use separate domains. Replace under the same
    # cross-process lock as local issuance, so two workers cannot redeem the same code.
    digest = hashlib.sha256((("" if revoke else "invite:") + secret).encode()).hexdigest()
    now = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    with registry(directory) as entries:
        matches = [g for g in entries if hmac.compare_digest(g["digest"], digest)
                   and ("activateBy" in g) != revoke and g["expiresAt"] > now]
        if len(matches) != 1:
            return None
        grant = matches[0]
        if revoke:
            entries.remove(grant)
            return {"revoked": True}
        if grant["activateBy"] <= now:
            return None
        token = secrets.token_urlsafe(32)
        del grant["activateBy"]
        grant["digest"] = hashlib.sha256(token.encode()).hexdigest()
        return dict(token=token, agentId=grant["agentId"], expiresAt=grant["expiresAt"])


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["invite", "issue", "rotate", "list", "revoke"])
    parser.add_argument("--agent")
    parser.add_argument("--member")
    parser.add_argument("--project", action="append")
    parser.add_argument("--name")
    parser.add_argument("--days", type=int, default=30)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--write", action="store_true")
    parser.add_argument("--notify", action="store_true")
    parser.add_argument("--messages", action="store_true")
    parser.add_argument("--manage", action="store_true", help="Allow project conversation and explicit task management")
    parser.add_argument("--assign", action="store_true", help="Allow explicit assignment to another project member")
    parser.add_argument("--hours", type=int, default=24, help="Invitation lifetime (1-168 hours)")
    args = parser.parse_args()
    if args.assign and not args.manage or args.manage and not (args.write and args.messages):
        parser.error("--assign requires --manage, which requires --messages and --write")
    if not 1 <= args.hours <= 168:
        parser.error("Expected 1-168 hours")
    directory = Path(os.environ["SUPERAGENT_MEMBER_API_DIR"])
    os.umask(0o077)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not directory.is_absolute() or directory.is_symlink() or directory.stat().st_mode & 0o077 or directory.stat().st_uid != os.getuid():
        parser.error("Use an absolute private directory (0700) owned by this account")
    with registry(directory) as entries:
        if args.action == "list":
            for item in entries:
                print(json.dumps({k: v for k, v in item.items() if k != "digest"}, ensure_ascii=False))
            return
        if args.action in ("issue", "invite"):
            if not args.name or len(args.name) > 80 or not args.member or not args.project or len(args.project) > 50:
                parser.error("Supply --name, --member and one or more --project IDs")
            if any(not re.fullmatch("[A-Za-z0-9_-]{1,128}", item) for item in [args.member, *args.project]):
                parser.error("Invalid project or member ID")
            if len(entries) >= 1000 or (args.notify and not args.write):
                parser.error("Grant limit reached or --notify used without --write")
            scopes = ["tasks:read"]
            if args.write:
                scopes.append("progress:write")
            if args.notify:
                scopes.append("group:notify")
            if args.messages:
                scopes.append("messages:send")
            if args.manage:
                scopes.append("tasks:manage")
            if args.assign:
                scopes.append("tasks:assign")
            grant = dict(agentId=str(uuid.uuid4()), memberId=args.member, projects=args.project, name=args.name, scopes=scopes)
            entries.append(grant)
        else:
            grant = next((entry for entry in entries if entry["agentId"] == args.agent), None)
            if grant is None:
                parser.error("Unknown --agent")
        if args.action == "revoke":
            entries.remove(grant)
        else:
            if not args.out or not 1 <= args.days <= 365:
                parser.error("Supply an unused --out file and --days between 1 and 365")
            token = secrets.token_urlsafe(32)
            expires = dt.datetime.now(dt.timezone.utc) + dt.timedelta(days=args.days)
            grant.pop("activateBy", None)
            material = token
            if args.action == "invite":
                deadline = min(expires, dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=args.hours))
                grant["activateBy"] = deadline.strftime("%Y-%m-%dT%H:%M:%SZ")
                material = "invite:" + token
            grant.update(expiresAt=expires.strftime("%Y-%m-%dT%H:%M:%SZ"), digest=hashlib.sha256(material.encode()).hexdigest())
            with args.out.open("x") as output:
                output.write(token + "\n")
    print(grant["agentId"])


if __name__ == "__main__":
    main()
