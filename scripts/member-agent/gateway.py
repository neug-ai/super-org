"""Public member API. Only typed commands cross the local socket, never a URL or arbitrary headers."""
import http.client
import json
import os
import re
import socket
from pathlib import Path

from grants import exchange
from flask import Flask, jsonify, request
from werkzeug.exceptions import HTTPException, RequestEntityTooLarge

BASE = "/agent/v1"


class LocalConnection(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(5)
        self.sock.connect(str(self.socket_path))


def create_app(directory=None):
    app = Flask(__name__, static_folder=None)
    app.config.update(MAX_CONTENT_LENGTH=16384, PROVIDE_AUTOMATIC_OPTIONS=False)
    path = Path(directory or os.environ["SUPERAGENT_MEMBER_API_DIR"]) / "member.sock"

    @app.errorhandler(HTTPException)
    def error(exc):
        return jsonify(error=exc.name.lower().replace(" ", "_")), exc.code

    @app.after_request
    def headers(response):
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        if response.status_code == 429:
            response.headers["Retry-After"] = "60"
        if response.status_code == 401:
            response.headers["WWW-Authenticate"] = "Bearer"
        return response

    def call(action, **args):
        auth = request.headers.get("Authorization", "")
        if not re.fullmatch(r"Bearer [A-Za-z0-9_-]{43}", auth):
            return jsonify(error="invalid_token"), 401
        conn = LocalConnection("localhost")
        conn.socket_path = path
        try:
            payload = json.dumps(dict(action=action, **args), ensure_ascii=False, allow_nan=False).encode()
            conn.request("POST", "/", body=payload, headers={"Content-Type": "application/json", "Authorization": auth})
            response = conn.getresponse()
            return jsonify(json.loads(response.read())), response.status
        except (OSError, http.client.HTTPException):
            return jsonify(error="service_unavailable"), 503
        except (ValueError, RecursionError):
            return jsonify(error="invalid_request"), 400
        finally:
            conn.close()

    @app.before_request
    def allow_upload():
        if request.endpoint not in ("progress", "messages") or (request.content_length or 0) <= 16384:
            return
        if request.content_length > 12 * 1024 * 1024:
            raise RequestEntityTooLarge()
        # Authenticate before buffering large request bodies. Commands recheck grants on submission.
        result, status = call("me")
        if status != 200:
            return result, status
        request.max_content_length = 12 * 1024 * 1024

    def submission():
        body = request.get_json()
        if (request.content_length or 0) > 16384:
            if not isinstance(body, dict) or not body.get("files"):
                raise RequestEntityTooLarge()
            facts = {k: v for k, v in body.items() if k != "files"}
            if len(json.dumps(facts, ensure_ascii=False).encode()) > 16384:
                raise RequestEntityTooLarge()
        return body

    @app.get(BASE + "/files/<uuid:file_id>")
    def file_content(file_id):
        return call("file", fileId=str(file_id))

    @app.post(BASE + "/activate")
    @app.post(BASE + "/devices/revoke")
    def device():
        match = re.fullmatch(r"Bearer ([A-Za-z0-9_-]{43})", request.headers.get("Authorization", ""))
        if not match:
            return jsonify(error="invalid_credential"), 401
        try:
            result = exchange(path.parent, match[1], revoke=request.path.endswith("/revoke"))
        except (OSError, ValueError, KeyError):
            return jsonify(error="credentials_unavailable"), 503
        if not result:
            return jsonify(error="invalid_credential"), 401
        return jsonify(result)

    @app.get(BASE + "/me")
    def me():
        return call("me")

    @app.get(BASE + "/projects")
    def projects():
        return call("projects")

    @app.get(BASE + "/tasks")
    def all_my_tasks():
        return call("myTasks")

    @app.get(BASE + "/projects/<project>/tasks")
    def tasks(project):
        if request.args.get("assignee", "me") != "me":
            return jsonify(error="invalid_request"), 400
        return call("tasks", projectId=project)

    @app.get(BASE + "/projects/<project>/tasks/<task>")
    def task_detail(project, task):
        return call("tasks", projectId=project, taskId=task)

    @app.post(BASE + "/projects/<project>/tasks/<task>/progress")
    def progress(project, task):
        body = submission()
        if not isinstance(body, dict):
            return jsonify(error="invalid_request"), 400
        return call("progress", projectId=project, taskId=task, body=body,
                    requestKey=request.headers.get("Idempotency-Key", ""))

    @app.post(BASE + "/messages")
    @app.post(BASE + "/projects/<project>/messages")
    def messages(project=None):
        body = submission()
        if not isinstance(body, dict):
            return jsonify(error="invalid_request"), 400
        route = {"projectId": project} if project is not None else {}
        result, status = call("message", body=body, requestKey=request.headers.get("Idempotency-Key", ""), **route)
        if status == 200 and result.get_json()["business"]["state"] == "queued":
            status = 202
        return result, status

    @app.get(BASE + "/operations/<operation>")
    def operation_result(operation):
        return call("operation", operationId=operation)

    @app.get(BASE + "/inbox")
    def inbox():
        cursor = request.args.get("after", "0")
        if not re.fullmatch(r"[0-9]{1,16}", cursor):
            return jsonify(error="invalid_cursor"), 400
        return call("inbox", after=int(cursor))

    return app
