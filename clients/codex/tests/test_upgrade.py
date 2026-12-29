import importlib.util
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]


def load_file(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


app = load_file("installer", ROOT / "install.py")
client = load_file("client", ROOT / app.SCRIPT)
files = {name: (ROOT / name).read_text() for name in app.FILES}
version = json.loads(files[app.MANIFEST])["version"]
public = {"host": "127.0.0.1", "port": 8000, "pin": "sha256//" + "X"*43 + "=", "ca": "fake"}


class UpgradeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.root = self.home / "marketplace"
        self.old = dict(files)
        self.old[app.MANIFEST] = json.dumps({"name": "superorg", "version": "0.2.0"})
        self.old[app.SCRIPT] = "# previous release"
        for name, data in self.old.items():
            target = self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(data)
        self.profile = self.home / "connection.json"
        self.profile.write_text('{"expiresAt":"2001-01-01T00:00:00Z","token":"private"}')
        self.modes = self.home / "workspaces.json"
        self.modes.write_text('{"demo":{"mode":"auto"}}')
        self.profile.chmod(0o600)
        self.modes.chmod(0o600)
        self.before = [p.read_bytes() for p in (self.profile, self.modes)]
        self.active = "0.2.0"
        self.fail = False
        self.calls = []
        for replacement in (patch.object(app, "BASE", self.home), patch.object(client, "HOME", self.home),
                            patch.object(app, "DOWNLOAD", public), patch.object(app, "run", self.run_codex),
                            patch.object(app, "fetch", side_effect=AssertionError("unexpected account request"))):
            replacement.start()
            self.addCleanup(replacement.stop)
        output = contextlib.redirect_stdout(io.StringIO())
        output.__enter__()
        self.addCleanup(output.__exit__, None, None, None)

    def run_codex(self, *args):
        self.assertEqual(args[0], "codex")
        if args[2] == "marketplace":
            return json.dumps({"marketplaces": [{"name": app.MARKET, "root": str(self.root)}]})
        if args[2] == "list":
            return json.dumps({"installed": [{"pluginId": app.PLUGIN, "version": self.active, "enabled": True}]})
        self.assertEqual(args[2], "add")
        self.active = json.loads((self.root / app.MANIFEST).read_text())["version"]
        self.calls.append(self.active)
        return json.dumps({"version": "stale" if self.fail and self.active == version else self.active,
                           "pluginId": app.PLUGIN, "installedPath": str(self.root / "plugins/superorg")})

    def test_upgrade_expired_without_ever_activating_or_modifying_account(self):
        for update in (True, False):
            app.install("codex", {"files": files}, update=update)
        self.assertEqual(self.active, version)
        self.assertEqual(self.before, [p.read_bytes() for p in (self.profile, self.modes)])
        self.assertEqual(client.local_read("distribution.json"), public)

    def test_version_check_does_not_install(self):
        app.install("codex", {"files": files}, versions=True)
        self.assertEqual(self.calls, [])
        self.assertFalse((self.home / "distribution.json").exists())

    def test_mismatched_install_rolls_back_source_and_cache(self):
        self.fail = True
        with self.assertRaises(app.Stop):
            app.install("codex", {"files": files}, update=True)
        self.assertEqual(self.calls, [version, "0.2.0"])
        self.assertTrue(app.same_package(self.root, self.old))
        self.assertEqual(self.before, [p.read_bytes() for p in (self.profile, self.modes)])

    def test_prevents_downgrade_and_external_overwrite(self):
        self.active = "100.0.0"
        with self.assertRaises(app.Stop):
            app.install("codex", {"files": files}, update=True)
        self.active = "0.2.0"
        self.root = self.root.rename(self.home / "checkout")
        with self.assertRaises(app.Stop):
            app.install("codex", {"files": files}, update=True)
        self.assertTrue(app.same_package(self.root, self.old))
        self.assertEqual(self.calls, [])

    def test_torn_release_rejected(self):
        data = json.dumps({"files": files}).encode()
        with patch.object(app, "fetch", original_fetch), patch.object(app.subprocess, "run",
                return_value=Mock(returncode=0, stdout=data + b"\n200")):
            with self.assertRaises(app.Stop):
                app.fetch(dict(public, bundleDigest="invalid"))
            self.assertEqual(app.fetch(dict(public, bundleDigest=hashlib.sha256(data).hexdigest()))["files"], files)

    def test_check_has_no_member_headers_and_does_not_execute_installer(self):
        client.local_write("distribution.json", public)
        response = b'{"name":"superorg","version":"0.10.0"}\n200'
        with patch.object(client.subprocess, "run", return_value=Mock(returncode=0, stdout=response)) as run:
            self.assertTrue(client.plugin_update(True)["updateAvailable"])
            self.assertEqual(run.call_count, 1)
            self.assertTrue(run.call_args.args[0][-1].endswith("/version.json"))
            self.assertIn("--pinnedpubkey", run.call_args.args[0])
            self.assertNotIn("private", str(run.call_args))

    def test_no_redirect_or_failed_download_can_launch_installer(self):
        client.local_write("distribution.json", public)
        for status in (b"302", b"401", b"500"):
            with patch.object(client.subprocess, "run", return_value=Mock(returncode=0, stdout=b"script\n" + status)) as run:
                with self.assertRaises(client.Problem):
                    client.plugin_update(False)
                self.assertEqual(run.call_count, 1)


original_fetch = app.fetch


class RegistrationRelayTests(unittest.TestCase):
    def test_only_exact_creation_route_with_bounded_json_and_idempotency_key(self):
        import time
        import uuid
        from email.message import Message
        relay = load_file("registration_relay", ROOT / "share.py")
        data = b'{"name":"Export"}'
        req = Mock()
        req.command = "POST"
        req.path = "/agent/v1/projects"
        req.server.expires = time.time() + 10
        req.server.server_address = ("127.0.0.1", 8000)
        req.headers = Message()
        req.headers["Authorization"] = "Bearer " + "z" * 43
        req.headers["Content-Length"] = str(len(data))
        req.headers["Content-Type"] = "application/json"
        req.rfile = io.BytesIO(data)
        with patch.object(relay.http.client, "HTTPSConnection") as connect:
            relay.Download.api(req)
            req.reply.assert_called_with(400)
            connect.assert_not_called()
            req.headers["Idempotency-Key"] = str(uuid.uuid4())
            req.path = "/agent/v1/projects/other"
            relay.Download.api(req)
            req.reply.assert_called_with(404)
            req.path = "/agent/v1/projects"
            req.headers.replace_header("Content-Length", "16385")
            relay.Download.api(req)
            req.reply.assert_called_with(400)
            connect.assert_not_called()
            req.headers.replace_header("Content-Length", str(len(data)))
            relay.Download.api(req)
            connect.return_value.request.assert_called_once_with("POST", "/agent/v1/projects", body=data, headers={
                "Authorization": req.headers["Authorization"], "Idempotency-Key": req.headers["Idempotency-Key"],
                "Content-Type": "application/json"})


if __name__ == "__main__":
    unittest.main()
