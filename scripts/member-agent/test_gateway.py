import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from gateway import BASE, create_app


class GatewayTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.client = create_app(self.directory.name).test_client()
        self.auth = {"Authorization": "Bearer " + secrets.token_urlsafe(32)}

    def test_no_management_or_fallback_routes(self):
        for path in ["/", "/orchestrator/projects", BASE + "/admin", BASE + "/projects/a/tasks/b/reviews"]:
            self.assertEqual(self.client.get(path, headers=self.auth).status_code, 404)
        self.assertEqual(self.client.get(BASE + "/me?key=invalid").status_code, 401)
        self.assertEqual(self.client.get(BASE + "/me", headers=self.auth).status_code, 503)
        self.assertEqual(self.client.get(BASE + "/inbox?after=-1", headers=self.auth).status_code, 400)

    @patch("gateway.LocalConnection")
    def test_rejects_bad_payloads(self, connection):
        connection.return_value.getresponse.return_value.status = 200
        connection.return_value.getresponse.return_value.read.return_value = b"{}"
        path = BASE + "/projects/p/messages"
        self.assertEqual(self.client.post(path, json=["no"], headers=self.auth).status_code, 400)
        self.assertEqual(self.client.post(path, json={"text": "a" * 20000}, headers=self.auth).status_code, 413)
        self.assertEqual(self.client.post(path, data="bad", headers=self.auth).status_code, 415)

    @patch("gateway.LocalConnection")
    def test_gateway_forwards_only_fixed_commands(self, connection):
        local = connection.return_value
        response = local.getresponse.return_value
        response.status = 200
        response.read.return_value = b'{"business":{"state":"queued"}}'
        headers = {**self.auth, "X-User": "admin", "Idempotency-Key": "a"}
        result = self.client.post(BASE + "/projects/p/messages", json={"text": "hi"}, headers=headers)
        self.assertEqual(result.status_code, 202)
        self.assertEqual(result.headers["Cache-Control"], "no-store")
        self.assertEqual(local.request.call_args.args, ("POST", "/"))
        self.assertNotIn("X-User", local.request.call_args.kwargs["headers"])
        self.assertEqual(json.loads(local.request.call_args.kwargs["body"]),
                         dict(action="message", projectId="p", requestKey="a", body={"text": "hi"}))

    @patch("gateway.LocalConnection")
    def test_automatic_routing_does_not_inject_an_operator_or_project(self, connection):
        local = connection.return_value
        response = local.getresponse.return_value
        response.status = 200
        response.read.return_value = b'{"business":{"state":"queued"}}'
        result = self.client.post(BASE + "/messages", json={"text": "what is next?"},
                                  headers={**self.auth, "Idempotency-Key": "a", "X-Project": "someone-else"})
        self.assertEqual(result.status_code, 202)
        self.assertEqual(json.loads(local.request.call_args.kwargs["body"]),
                         dict(action="message", requestKey="a", body={"text": "what is next?"}))
        self.client.get(BASE + "/tasks", headers=self.auth)
        self.assertEqual(json.loads(local.request.call_args.kwargs["body"]), dict(action="myTasks"))

    @patch("gateway.LocalConnection")
    def test_large_files_require_auth_and_use_fixed_read_route(self, connection):
        local = connection.return_value
        response = local.getresponse.return_value
        response.status = 200
        response.read.return_value = b'{"business":{"state":"queued"}}'
        body = {"text": "report", "files": [{"base64": "a" * 50000}]}
        self.assertEqual(self.client.post(BASE + "/messages", json=body).status_code, 401)
        self.assertFalse(local.request.called)
        sent = self.client.post(BASE + "/messages", json=body, headers=self.auth)
        self.assertEqual(sent.status_code, 202)
        self.assertEqual(json.loads(local.request.call_args.kwargs["body"])["body"], body)
        file_id = "34df53b3-1d7d-40b3-a547-5cca2457cb7f"
        result = self.client.get(BASE + "/files/" + file_id, headers=self.auth)
        self.assertEqual(result.headers["X-Content-Type-Options"], "nosniff")
        self.assertEqual(json.loads(local.request.call_args.kwargs["body"]), dict(action="file", fileId=file_id))
        self.assertEqual(self.client.get(BASE + "/files/wrong", headers=self.auth).status_code, 404)

    def test_invitation_is_single_use_and_devices_revoke_independently(self):
        root = Path(self.directory.name)
        def invite(n):
            code = root / str(n)
            subprocess.check_output([sys.executable, str(Path(__file__).with_name("grants.py")),
                "invite", "--project", "p", "--member", "a", "--name", "device", "--messages", "--write",
                "--manage", "--assign", "--out", str(code)], env={**os.environ, "SUPERAGENT_MEMBER_API_DIR": str(root)})
            self.assertEqual(code.stat().st_mode & 0o777, 0o600)
            return {"Authorization": "Bearer " + code.read_text().strip()}
        first, second, expired = [invite(n) for n in range(3)]
        db = root / "grants.json"
        entries = json.loads(db.read_bytes())
        entries[2]["activateBy"] = "2024-01-01T00:00:00Z"
        db.write_text(json.dumps(entries))
        def redeem(auth):
            return create_app(root).test_client().post(BASE + "/activate", headers=auth)
        self.assertEqual(redeem(expired).status_code, 401)
        self.assertEqual(self.client.post(BASE + "/devices/revoke", headers=first).status_code, 401)
        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            results = list(pool.map(redeem, [first] * 4))
        self.assertEqual(sorted(r.status_code for r in results), [200, 401, 401, 401])
        active = next(r for r in results if r.status_code == 200)
        self.assertEqual(active.headers["Cache-Control"], "no-store")
        token = active.get_json()["token"]
        self.assertNotIn(token, db.read_text())
        self.assertNotIn(first["Authorization"].split()[1], db.read_text())
        bearer = {"Authorization": "Bearer " + token}
        self.assertEqual(redeem(bearer).status_code, 401)
        other = redeem(second).get_json()
        self.assertNotEqual(other["agentId"], active.get_json()["agentId"])
        self.assertEqual(self.client.post(BASE + "/devices/revoke", headers=bearer).status_code, 200)
        self.assertEqual(self.client.post(BASE + "/devices/revoke", headers=bearer).status_code, 401)
        self.assertEqual(json.loads(db.read_text())[0]["agentId"], other["agentId"])

    def test_issue_rotate_revoke(self):
        root = Path(self.directory.name)
        def admin(*args):
            return subprocess.check_output([sys.executable, str(Path(__file__).with_name("grants.py")), *args],
                                           env={**os.environ, "SUPERAGENT_MEMBER_API_DIR": str(root)}, text=True).strip()
        key = root / "one"
        agent = admin("issue", "--project", "p", "--member", "m", "--name", "test", "--out", str(key))
        self.assertEqual(key.stat().st_mode & 0o777, 0o600)
        token = key.read_text().strip()
        expected = hashlib.sha256(token.encode()).hexdigest()
        self.assertNotIn(token, (root / "grants.json").read_text())
        self.assertNotIn(expected, admin("list"))
        self.assertEqual(json.loads((root / "grants.json").read_text())[0]["digest"], expected)
        self.assertEqual(admin("rotate", "--agent", agent, "--out", str(root / "two")), agent)
        self.assertNotIn(expected, (root / "grants.json").read_text())
        admin("revoke", "--agent", agent)
        self.assertEqual(admin("list"), "")


if __name__ == "__main__":
    unittest.main()
