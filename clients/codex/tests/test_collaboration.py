import concurrent.futures
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import uuid

root = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("project_client", root / "plugins/superorg/skills/superorg-sync/scripts/superorg.py")
s = importlib.util.module_from_spec(spec)
spec.loader.exec_module(s)


class Client:
    identity = "device"
    config = {"baseUrl": "https://example.org/agent/v1"}

    def __init__(self):
        self.calls = []
        self.projects = [{"id": "p", "name": "Alpha", "agentSync": True}, {"id": "q", "name": "Beta"}]
        self.events = [{"eventId": "1", "projectId": "p", "type": "project.suggestion", "summary": "test content"},
                       {"eventId": "2", "projectId": "q", "type": "message.result"}]

    def call(self, path, body=None, key=None):
        self.calls.append(path)
        if path == "me":
            return {"agentId": self.identity, "projects": self.projects}
        if path.endswith("messages"):
            return {"operationId": str(uuid.uuid4())}
        if path.startswith("operations/"):
            return {"operationId": path.split("/")[-1]}
        if "inbox?after=" in path:
            after = int(path.split("=")[1])
            events = [e for e in self.events if int(e["eventId"]) > after and
                      (not path.startswith("projects/") or e["projectId"] == path.split("/")[1])][:50]
            return {"events": events, "nextCursor": events[-1]["eventId"] if events else str(after)}
        raise AssertionError("Unexpected API route")


class Collaboration(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.client = Client()
        scope = patch.object(s, "HOME", self.home)
        scope.start()
        self.addCleanup(scope.stop)
        s.local_write("connection.json", dict(self.client.config, agentId=self.client.identity))

    def test_opt_in_hint_is_local_and_throttled(self):
        event = {"hook_event_name": "UserPromptSubmit", "cwd": str(Path.cwd()), "prompt": "private"}
        s.bind_project(self.client, ".", "Alpha")
        self.assertIsNone(s.hook(event))
        s.bind_project(self.client, ".", "p", True)
        with patch.object(s, "Client", side_effect=AssertionError):
            self.assertIn("sync --if-due", str(s.hook(event)))
            self.assertNotIn("private", str(s.hook(event)))
        self.assertEqual(len(s.sync_inbox(self.client, if_due=True)["events"]), 1)
        self.assertIsNone(s.hook(event))
        self.client.calls.clear()
        self.assertTrue(s.sync_inbox(self.client, if_due=True)["skipped"])
        self.assertFalse(self.client.calls)
        s.bind_project(None, ".", None)
        with self.assertRaises(s.Problem):
            s.sync_inbox(self.client, if_due=True)

    def test_project_device_and_global_cursors_are_distinct(self):
        sync = lambda selector: s.sync_inbox(self.client, selector)["events"]
        self.assertEqual(sync("p"), [self.client.events[0]])
        self.assertEqual(sync("Alpha"), [])
        self.assertEqual(sync("q"), [self.client.events[1]])
        self.assertIn("inbox?after=0", self.client.calls)
        self.assertIn("projects/p/inbox?after=1", self.client.calls)
        self.assertEqual(sync(None), self.client.events)
        self.client.identity = "second"
        self.assertEqual(len(sync("p")), 1)
        for path in self.home.glob("inbox-*.json"):
            self.assertNotIn("test content", path.read_text())
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_failed_output_does_not_consume_events(self):
        with self.assertRaises(BrokenPipeError):
            s.sync_inbox(self.client, "p", emit=lambda _: self.broken())
        self.assertEqual(len(s.sync_inbox(self.client, "p")["events"]), 1)
        with patch.object(self.client, "call", return_value={"events": [], "nextCursor": "999"}):
            with self.assertRaises(s.Problem):
                s.sync_inbox(self.client)
        self.assertEqual(len(s.sync_inbox(self.client)["events"]), 2)

    def broken(self):
        raise BrokenPipeError()

    def test_concurrent_pulls_do_not_repeat_events(self):
        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            pages = list(pool.map(lambda _: s.sync_inbox(self.client, "p"), range(4)))
        self.assertEqual(sum(len(p["events"]) for p in pages), 1)

    def test_suggestions_require_enabled_project_and_exact_selection(self):
        for project in ["q", "unavailable", "../p"]:
            with self.assertRaises(s.Problem):
                s.route_submission(self.client, "suggestion", {"text": "improve this"}, project)
        with self.assertRaises(s.Problem):
            s.route_submission(self.client, "suggestion", {"text": "idea", "private": True}, "p")
        body, pid = s.route_submission(self.client, "suggestion", {"projectId": "p", "text": "idea"}, None)
        self.assertEqual(pid, "p")
        self.assertNotIn("projectId", body)
        self.assertEqual(body["intent"], "apply")
        self.assertNotIn("messages", self.client.calls)

    def test_binding_does_not_grant_writes_or_follow_names_after_removal(self):
        s.bind_project(self.client, ".", "Alpha")
        self.assertEqual(s.settings(".")["mode"], "manual")
        self.assertEqual(s.route_submission(self.client, "ask", {"text": "status"}, None)[1], "p")
        with self.assertRaises(s.Problem):
            s.route_submission(self.client, "report", {"text": "progress", "projectName": "Beta"}, None)
        self.client.projects = [{"id": "other", "name": "p"}]
        with self.assertRaises(s.Problem):
            s.route_submission(self.client, "report", {"text": "progress"}, None)
        with self.assertRaises(s.Problem):
            s.sync_inbox(self.client)
        s.local_write("connection.json", dict(self.client.config, agentId="second"))
        self.assertEqual(s.settings("."), {"mode": "manual"})

    def test_project_specific_dedupe_and_legacy_route(self):
        body = {"text": "status", "intent": "apply"}
        first = s.submit(self.client, body, project_id="p")
        self.assertEqual(first, s.submit(self.client, body, project_id="p"))
        self.assertNotEqual(first, s.submit(self.client, body, project_id="q"))
        self.assertNotEqual(first, s.submit(self.client, body))
        self.assertEqual([p for p in self.client.calls if p.endswith("messages")],
                         ["projects/p/messages", "projects/q/messages", "messages"])

    def test_creation_needs_authorized_team_and_clear_names(self):
        data = {"name": "Export", "memberNames": ["Ben"]}
        with self.assertRaises(s.Problem):
            s.create_project(self.client, data)
        for project in self.client.projects:
            project["canCreateProjects"] = True
        with self.assertRaises(s.Problem):
            s.create_project(self.client, data)
        with self.assertRaises(s.Problem):
            s.create_project(self.client, data, "missing")
        for field in [{"memberNames": "Ben"}, {"ownerId": "fake"}, {"name": "token=secret"},
                      {"teamProjectId": "p"}, {"dingTalkGroup": "abc"}, {"memberIds": ["../p"]}]:
            with self.assertRaises(s.Problem):
                s.create_project(self.client, dict(data, **field), "Alpha")
        self.assertNotIn("projects", self.client.calls)

    def test_creation_keeps_binding_and_reuses_operation_on_retry(self):
        self.client.projects[0]["canCreateProjects"] = True
        s.bind_project(self.client, ".", "q")
        before = s.settings(".")
        old = self.client.call
        receipt = {"operationId": str(uuid.uuid4()), "business": {"tool": "project.create", "state": "applied"},
                   "projectId": "new"}
        requests = []

        def call(path, body=None, key=None):
            if path == "projects":
                requests.append((body, key))
                return receipt
            if path == "operations/" + receipt["operationId"]:
                return receipt
            return old(path, body, key)

        data = {"name": "Export", "memberNames": ["Ben"]}
        with patch.object(self.client, "call", side_effect=call):
            self.assertEqual(s.create_project(self.client, data), receipt)
            self.assertEqual(s.create_project(self.client, data, "Alpha"), receipt)
        self.assertEqual(len(requests), 1)
        self.assertEqual(requests[0][0], dict(data, teamProjectId="p"))
        self.assertTrue(uuid.UUID(requests[0][1]))
        self.assertEqual(before, s.settings("."))
        self.assertNotIn("messages", self.client.calls)

    def test_creation_never_accepts_task_or_malformed_receipt(self):
        self.client.projects[0]["canCreateProjects"] = True
        for receipt in [{"business": {"state": "applied", "tool": "task.create"}, "projectId": "p"},
                        {"business": {"state": "applied", "tool": "project.create"}},
                        {"business": {"state": "queued", "tool": "project.create"}, "projectId": "p"}]:
            with patch.object(s, "submit", return_value=receipt), self.assertRaises(s.Problem):
                s.create_project(self.client, {"name": "Export"})
