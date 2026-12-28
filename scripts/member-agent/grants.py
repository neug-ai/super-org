"""Local-only credential administration. No bearer secret is printed or saved in grants.json."""
import argparse
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import tempfile
import uuid


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["issue", "rotate", "list", "revoke"])
    parser.add_argument("--agent")
    parser.add_argument("--member")
    parser.add_argument("--project", action="append")
    parser.add_argument("--name")
    parser.add_argument("--days", type=int, default=30)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--write", action="store_true")
    parser.add_argument("--notify", action="store_true")
    parser.add_argument("--messages", action="store_true")
    args = parser.parse_args()
    directory = Path(os.environ["SUPERAGENT_MEMBER_API_DIR"])
    os.umask(0o077)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not directory.is_absolute() or directory.is_symlink() or directory.stat().st_mode & 0o077 or directory.stat().st_uid != os.getuid():
        parser.error("Use an absolute private directory (0700) owned by this account")
    path = directory / "grants.json"
    with (directory / "grants.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        entries = json.loads(path.read_text()) if path.exists() else []
        if args.action == "list":
            for item in entries:
                print(json.dumps({k: v for k, v in item.items() if k != "digest"}, ensure_ascii=False))
            return
        if args.action == "issue":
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
            grant.update(expiresAt=expires.strftime("%Y-%m-%dT%H:%M:%SZ"), digest=hashlib.sha256(token.encode()).hexdigest())
            with args.out.open("x") as output:
                output.write(token + "\n")
        with tempfile.NamedTemporaryFile("w", dir=directory, delete=False) as temp:
            json.dump(entries, temp)
            temp.flush()
            os.fsync(temp.fileno())
        os.replace(temp.name, path)
        print(grant["agentId"])


if __name__ == "__main__":
    main()
