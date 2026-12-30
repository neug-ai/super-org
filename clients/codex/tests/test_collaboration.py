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

    def test_overview_uses_one_read_without_consuming_inbox(self):
        snapshot = {"teams": [{"name": "Lab", "projects": self.client.projects}]}
        with patch("sys.argv", ["superorg.py", "overview"]), patch.object(s, "Client", return_value=self.client), \
                patch.object(self.client, "call", return_value=snapshot) as call:
            self.assertEqual(s.main(), snapshot)
            call.assert_called_once_with("overview")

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

    def peer_update(self, event=3, task="t", member="ben", project="p", detail="16 cases passed"):
        return {"eventId": str(event), "projectId": project, "type": "project.progress",
                "from": {"name": member.title(), "memberId": member, "secret": "discarded"},
                "taskId": task, "taskTitle": "Same title", "status": "in-progress", "summary": detail,
                "at": "2026-01-02T10:00:00Z", "blocker": "waiting for review", "files": ["discarded"]}

    def board(self, project_id="p"):
        return {"operationId": str(uuid.uuid4()), "projectId": project_id,
                "reply": "Board: Same title done", "business": {"state": "answered"}}

    def test_project_ask_automatically_returns_both_sources_and_preserves_sync(self):
        import io
        import sys
        self.client.events.append(self.peer_update())
        s.bind_project(self.client, ".", "p", True)
        old = s.sync_inbox(self.client, "p")
        self.assertEqual(old["nextCursor"], "3")
        detail = "已完成第一轮验证。" * 105 + "P2 目标为 5%。"
        self.client.events.append(self.peer_update(4, task="t2", detail=detail))
        before = {p.name: p.read_bytes() for p in self.home.glob("inbox-*.json")}
        board = self.board()
        real = self.client.call

        def call(path, body=None, key=None):
            if path.endswith("messages"):
                self.assertEqual(path, "projects/p/messages")
                self.assertEqual(body["intent"], "ask")
                self.assertNotIn(detail, str(body))
                return board
            if path.startswith("operations/"):
                return board
            return real(path, body, key)

        for args in (["ask", "--project", "alpha"], ["ask"], ["status", board["operationId"], "--with-progress"]):
            with patch.object(s, "Client", return_value=self.client), patch.object(self.client, "call", side_effect=call), \
                    patch.object(sys, "argv", ["tool"] + args), patch.object(sys, "stdin", io.StringIO('{"text":"项目进度如何？"}')):
                result = s.main()
            self.assertEqual(result["reply"], board["reply"])
            entries = result["sharedProgress"]["entries"]
            self.assertEqual([e["taskId"] for e in entries], ["t2", "t"])
            self.assertEqual(entries[0]["summary"], detail)
            self.assertEqual(entries[0]["statusAtReport"], "in-progress")
            self.assertNotIn("discarded", str(result))
            self.assertNotIn("test content", str(result))
        self.assertEqual(before, {p.name: p.read_bytes() for p in self.home.glob("inbox-*.json")})
        self.assertEqual([e["eventId"] for e in s.sync_inbox(self.client, "p")["events"]], ["4"])

    def test_query_pages_by_sequence_and_filters_using_ids_not_titles(self):
        self.client.events = [self.peer_update(i, detail="obsolete") for i in range(1, 51)]
        self.client.events.extend([self.peer_update(51, detail="new"),
                                   self.peer_update(52, member="chris"), self.peer_update(53, task="other")])
        query = lambda **kw: s.with_progress(self.client, self.board(), **kw)["sharedProgress"]
        self.assertEqual(query()["total"], 3)
        self.assertIn("projects/p/inbox?after=50", self.client.calls)
        self.assertEqual(query(member="BEN")["total"], 2)
        self.assertEqual([e["summary"] for e in query(task_id="t", member="ben")["entries"]], ["new"])
        self.assertEqual(query(task_id="unknown")["state"], "empty")
        self.assertFalse(list(self.home.glob("inbox-*")))

    def test_query_does_not_fetch_other_projects_or_private_events(self):
        self.client.events = [self.peer_update(5, project="q", detail="wrong project"),
                              {"eventId": "6", "projectId": "p", "type": "message.result", "reply": "secret"}]
        data = {"events": self.client.events, "nextCursor": "6"}
        with patch.object(self.client, "call", side_effect=[{"agentId": "device", "projects": self.client.projects}, data]):
            progress = s.with_progress(self.client, self.board())["sharedProgress"]
            self.assertEqual(progress["state"], "empty")
            self.assertEqual(progress["entries"], [])
        self.assertEqual(s.with_progress(self.client, self.board("q"))["sharedProgress"]["state"], "disabled")
        self.assertFalse(any("inbox" in path for path in self.client.calls))
        with self.assertRaises(s.Problem):
            s.with_progress(self.client, self.board("q"), selected="p")
        for state in ("queued", "failed", "rejected", "applied"):
            receipt = dict(self.board(), business={"state": state})
            self.assertEqual(s.with_progress(self.client, receipt), receipt)
        receipt = self.board("")
        self.assertEqual(s.with_progress(self.client, receipt), receipt)

    def test_progress_unavailable_preserves_board_without_claiming_empty(self):
        for problem in (TimeoutError(), s.Problem("private cause"), ValueError()):
            with patch.object(self.client, "call", side_effect=problem):
                result = s.with_progress(self.client, self.board())
            self.assertEqual(result["reply"], self.board()["reply"])
            self.assertEqual(result["sharedProgress"]["state"], "unavailable")
            self.assertNotIn("private cause", str(result))
        with patch.object(self.client, "call", return_value={"agentId": "other", "projects": self.client.projects}) as call:
            self.assertEqual(s.with_progress(self.client, self.board())["sharedProgress"]["state"], "unavailable")
            call.assert_called_once_with("me")

    def test_progress_pages_are_complete_and_do_not_repeat(self):
        self.client.events = [self.peer_update(i, task="t%d" % i) for i in range(1, 13)]
        a = s.shared_progress(self.client, "p")
        b = s.shared_progress(self.client, "p", page=2)
        self.assertTrue(a["more"])
        self.assertFalse(b["more"])
        self.assertEqual([int(e["eventId"]) for e in a["entries"] + b["entries"]], list(range(12, 0, -1)))

    def test_board_only_never_reads_peer_reports(self):
        import io
        import sys
        receipt = self.board()
        with patch.object(s, "Client", return_value=self.client), patch.object(s, "submit", return_value=receipt), \
                patch.object(sys, "argv", ["tool", "ask", "--project", "Alpha", "--board-only"]), \
                patch.object(sys, "stdin", io.StringIO('{"text":"项目成员有哪些？"}')):
            self.assertEqual(s.main(), receipt)
        self.assertFalse(any("inbox" in path for path in self.client.calls))
