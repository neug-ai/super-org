import argparse
import concurrent.futures
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
import uuid

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "plugins/superorg"
SCRIPT = PLUGIN / "skills/superorg-sync/scripts/superorg.py"
spec = importlib.util.spec_from_file_location("superorg", SCRIPT)
s = importlib.util.module_from_spec(spec)
spec.loader.exec_module(s)


class Client:
    identity = "user"
    config = {"baseUrl": "https://example.org/agent/v1"}

    def __init__(self):
        self.projects = [{"projectId": "p", "projectName": "Test", "tasks": [
            {"id": "t", "title": "Experiment", "status": "in-progress"}]}]
        self.status = "active"
        self.op = str(uuid.uuid4())
        self.keys = []
        self.offline = False

    def call(self, path, body=None, key=None):
        if path == "tasks":
            return {"projects": self.projects}
        if path == "me":
            return {"agentId": self.identity, "scopes": ["tasks:read", "messages:send", "progress:write"],
                    "projects": [{"id": "p", "status": self.status}]}
        if path == "messages":
            self.keys.append(key)
            if self.offline:
                raise TimeoutError()
            return {"operationId": self.op, "business": {"state": "queued"}}
        assert path == "operations/" + self.op
        return {"operationId": self.op, "business": {"state": "applied"}, "groupDelivery": {"state": "accepted"}}


class Tests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.client = Client()
        self.report = {"text": "请登记 Experiment 首轮验证通过。", "event": "milestone", "taskId": "t"}
        self.args = argparse.Namespace(workspace=".", value="auto", task="Experiment", project=None)
        fake = patch.object(s, "HOME", self.home)
        fake.start()
        self.addCleanup(fake.stop)

    def bind(self):
        with patch.object(s, "Client", return_value=self.client):
            s.mode(self.args)

    def test_hook_is_local_opt_in_and_excludes_prompt(self):
        event = {"hook_event_name": "UserPromptSubmit", "cwd": str(Path.cwd()), "prompt": "sensitive prompt"}
        self.assertIsNone(s.hook(event))
        self.bind()
        with patch.object(s, "Client", side_effect=AssertionError):
            self.assertIn("auto", str(s.hook(event)))
            self.assertNotIn("sensitive prompt", str(s.hook(event)))
            self.assertIsNone(s.hook(dict(event, cwd=str(self.home))))
            self.args.value = "suggest"
            s.mode(self.args)
            self.assertIn("仅建议", str(s.hook(event)))
            self.args.value = "manual"
            s.mode(self.args)
            self.assertIsNone(s.hook(event))

    def test_hook_command_and_marketplace_are_portable(self):
        item = json.loads((ROOT / ".agents/plugins/marketplace.json").read_text())["plugins"][0]
        manifest = json.loads((PLUGIN / ".codex-plugin/plugin.json").read_text())
        self.assertEqual((ROOT / item["source"]["path"]).resolve(), PLUGIN)
        self.assertEqual(item["name"], manifest["name"])
        self.assertTrue((PLUGIN / manifest["skills"] / "superorg-sync/SKILL.md").is_file())
        command = json.loads((PLUGIN / "hooks/hooks.json").read_text())["hooks"]["UserPromptSubmit"][0]["hooks"][0]["command"]
        env = dict(os.environ, HOME=str(self.home), PLUGIN_ROOT=str(PLUGIN))
        subprocess.run([sys.executable, "-I", "-B", str(SCRIPT), "mode", "suggest"], env=env, check=True, capture_output=True)
        message = json.dumps({"hook_event_name": "UserPromptSubmit", "cwd": str(Path.cwd()), "prompt": "never echo"})
        result = subprocess.run(["/bin/sh", "-c", command], input=message, env=env, text=True, capture_output=True, check=True)
        self.assertNotIn("never echo", result.stdout)
        self.assertEqual(json.loads(result.stdout)["hookSpecificOutput"]["hookEventName"], "UserPromptSubmit")

    def test_manual_and_read_only(self):
        self.assertEqual(s.payload("ask", {"text": "我的进度？"}), {"text": "我的进度？", "intent": "ask"})
        self.assertEqual(s.payload("report", {"text": "已开工"}), {"text": "已开工", "intent": "apply"})
        self.assertEqual(s.payload("report", {"text": "已开工", "private": True})["notify"], "private")
        with self.assertRaises(s.Problem):
            s.payload("report", {"text": "已开工", "notify": "group"})

    def test_private_continuation_and_protected_fields(self):
        link = str(uuid.uuid4())
        data = {"text": "第二个", "replyTo": link, "conversationId": "turn-123"}
        self.assertEqual(s.payload("report", data), dict(data, intent="apply"))
        for extra in [{"agentId": "bob"}, {"memberId": "alice"}, {"sender": "x"}, {"conversationId": "../"},
                      {"replyTo": "untrusted"}, {"intent": "apply"}]:
            with self.assertRaises((s.Problem, ValueError)):
                s.payload("ask", dict(data, **extra))
        self.bind()
        with self.assertRaises(s.Problem):
            s.payload("auto", dict(self.report, replyTo=link), self.client)
        s.local_write("connection.json", {"agentId": "second", "baseUrl": self.client.config["baseUrl"]})
        self.assertEqual(s.settings("."), {"mode": "manual"})

    def test_auto_requires_opt_in_matching_task_event_and_account(self):
        with self.assertRaises(s.Problem):
            s.payload("auto", self.report, self.client)
        self.bind()
        body = s.payload("auto", self.report, self.client)
        self.assertEqual(body, {"text": self.report["text"], "intent": "progress", "taskId": "t"})
        for delta in ({"taskId": "wrong"}, {"projectName": "other"}, {"event": "plan"}):
            with self.assertRaises(s.Problem):
                s.payload("auto", dict(self.report, **delta), self.client)
        self.client.identity = "new"
        with self.assertRaises(s.Problem):
            s.payload("auto", self.report, self.client)

    def test_recheck_project_and_task(self):
        self.bind()
        self.client.status = "paused"
        with self.assertRaises(s.Problem):
            s.payload("auto", self.report, self.client)
        self.client.status = "active"
        task = self.client.projects[0]["tasks"][0]
        task["title"] = "renamed"
        with self.assertRaises(s.Problem):
            s.payload("auto", self.report, self.client)
        task["status"] = "done"
        with self.assertRaises(s.Problem):
            s.select_task(self.client, "t")
        self.client.projects.clear()
        with self.assertRaises(s.Problem):
            s.payload("auto", self.report, self.client)

    def test_ambiguous_title_needs_resolution(self):
        self.client.projects[0]["tasks"].append({"title": "Experiment", "id": "t2", "status": "todo"})
        with self.assertRaises(s.Problem):
            self.bind()
        self.args.task = "t2"
        self.bind()
        self.assertEqual(s.settings(".")["binding"]["taskId"], "t2")

    def test_timeout_and_concurrent_retries_reuse_one_key_without_storing_facts(self):
        self.client.offline = True
        with self.assertRaises(TimeoutError):
            s.submit(self.client, self.report)
        self.client.offline = False
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(lambda _: s.submit(self.client, self.report), range(6)))
        self.assertEqual(len(set(self.client.keys)), 1)
        self.assertTrue(all(result["operationId"] == self.client.op for result in results))
        with sqlite3.connect(self.home / "requests.sqlite") as db:
            self.assertNotIn("Experiment", str(db.execute("SELECT * FROM requests").fetchall()))
        s.submit(self.client, self.report, True)
        self.assertEqual(len(set(self.client.keys)), 2)

    def test_waits_for_notification_after_business_commit(self):
        data = {"operationId": self.client.op, "business": {"state": "applied"}, "groupDelivery": {"state": "queued"}}
        self.assertEqual(s.poll(self.client, data, 0), data)
        with patch.object(s.time, "sleep"):
            self.assertEqual(s.poll(self.client, data, 5)["groupDelivery"]["state"], "accepted")
            self.assertTrue(s.poll(Mock(call=Mock(side_effect=TimeoutError)), data, 5)["pending"])

    def test_private_input_and_non_https_are_rejected(self):
        for text in ("token: abc", "Bearer abc", "https://example.org", "/home/member/ppt", "me@example.org"):
            with self.assertRaises(s.Problem):
                s.payload("report", {"text": text})
        for url in ("http://example.org/agent/v1", "https://x@y/agent/v1", "https://example.org/agent/v1?redirect"):
            with self.assertRaises(s.Problem):
                s.endpoint(url)

    def test_never_follows_redirect_with_credentials(self):
        with patch.object(s.http.client, "HTTPSConnection") as conn:
            conn.return_value.getresponse.return_value.status = 302
            with self.assertRaises(s.Problem):
                s.Client({"token": "dummy", "baseUrl": self.client.config["baseUrl"]}).call("me")
            self.assertEqual(conn.call_count, 1)
            self.assertEqual(conn.return_value.request.call_count, 1)


    def test_temporary_transport_checks_pin_and_keeps_credentials_and_body_out_of_arguments(self):
        profile = {"baseUrl": "https://example.org:3192/agent/v1", "certificate": "test-cert",
                   "publicKeyPin": "sha256//" + "Q" * 43 + "=", "token": "private-token", "transportPort": 8000}
        client = s.Client(profile)
        with patch.object(s.subprocess, "run", return_value=Mock(returncode=0, stdout=b'{}\n202')) as run:
            self.assertEqual(client.call("messages", {"text": "private-note"}, str(uuid.uuid4())), {})
            args = run.call_args.args[0]
            self.assertEqual(args[-1], "https://example.org:8000/agent/v1/messages")
            self.assertIn("--pinnedpubkey", args)
            self.assertIn("--cacert", args)
            self.assertNotIn("private-token", str(args))
            self.assertNotIn("private-note", str(args))
            self.assertIn(b"Bearer private-token", run.call_args.kwargs["input"])
        with patch.object(s.subprocess, "run", return_value=Mock(returncode=90)) as run:
            with self.assertRaisesRegex(s.Problem, "curl 90"):
                client.call("messages", {"text": "abc"}, str(uuid.uuid4()))
            self.assertEqual(run.call_count, 1)




class FileTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.doc = self.root / "方案.html"
        self.doc.write_bytes(b"<h1>demo</h1>" + b"x" * 50000)

    def test_preview_excludes_original_and_path(self):
        preview = s.uploads([self.doc], preview=True)[0]
        self.assertEqual(preview["name"], self.doc.name)
        self.assertNotIn("base64", preview)
        self.assertEqual(preview["size"], self.doc.stat().st_size)
        self.assertNotIn(str(self.root), str(preview))
        self.assertEqual(preview["sha256"], s.uploads([self.doc])[0]["sha256"])

    def test_roundtrip_and_no_overwrite(self):
        target = self.root / "saved.html"
        file_id = str(uuid.uuid4())
        def reply(path):
            self.assertEqual(path, "files/" + file_id)
            return dict(s.uploads([self.doc])[0], fileId=file_id, size=self.doc.stat().st_size)
        client = Mock(call=reply)
        info = s.download(client, file_id, target)
        self.assertNotIn("base64", info)
        self.assertEqual(target.read_bytes(), self.doc.read_bytes())
        with self.assertRaises(s.Problem):
            s.download(client, file_id, target)
        corrupt = dict(reply("files/" + file_id), sha256="0" * 64)
        with self.assertRaises(s.Problem):
            s.download(Mock(call=lambda _: corrupt), file_id, self.root / "bad")
        self.assertFalse((self.root / "bad").exists())

    def test_rejects_non_regular_and_excess_files(self):
        link = self.root / "link.md"
        link.symlink_to(self.doc)
        for paths in [[link], [self.doc, self.doc], [self.doc] * 4, [self.root / ".env"], [self.root / "gone.md"]]:
            with self.assertRaises(s.Problem):
                s.uploads(paths)
        with self.doc.open("wb") as f:
            f.truncate(s.MAX_BYTES + 1)
        with self.assertRaises(s.Problem):
            s.uploads([self.doc])

    def test_deduplication_includes_bytes(self):
        client = Client()
        with patch.object(s, "HOME", self.root):
            for text in ("one", "one", "two"):
                self.doc.write_text(text)
                s.submit(client, {"text": "task", "files": s.uploads([self.doc])})
            self.assertEqual(len(set(client.keys)), 2)


if __name__ == "__main__":
    unittest.main()
