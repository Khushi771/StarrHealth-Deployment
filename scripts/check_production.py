"""Smoke-test the protected stack with disposable credentials, database and TLS."""

import json
import os
import secrets
import socket
import ssl
import subprocess
import tempfile
from pathlib import Path

import httpx
from argon2 import PasswordHasher

ROOT = Path(__file__).resolve().parents[1]


def check(folder):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    origin = f"https://127.0.0.1:{port}"
    password = secrets.token_urlsafe(32)
    for name in ("application_password", "bootstrap_password", "model_key", "soap_password"):
        (folder / name).write_text(secrets.token_urlsafe(32))
    accounts = {"test": {"role": "officer", "hash": PasswordHasher().hash(password)}}
    (folder / "accounts.json").write_text(json.dumps(accounts))
    cert = folder / "tls.crt"
    subprocess.run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=localhost",
            "-addext",
            "subjectAltName=IP:127.0.0.1",
            "-keyout",
            folder / "tls.key",
            "-out",
            cert,
        ],
        check=True,
        stderr=subprocess.DEVNULL,
    )
    # Disposable fixture directory is private. Container UIDs need read access.
    for file in folder.iterdir():
        file.chmod(0o444)
    env = {
        k: v
        for k, v in os.environ.items()
        if k in ("HOME", "PATH", "USER", "XDG_RUNTIME_DIR") or k.startswith("DOCKER_")
    }
    env.update(
        SECRET_DIR=str(folder),
        PUBLIC_ORIGIN=origin,
        TLS_PORT=str(port),
        APPROVED_INDIA_HOSTS="mock.invalid",
        MODEL_GATEWAY_ORIGIN="https://mock.invalid",
        SOAP_ENDPOINT_URL="https://mock.invalid/core",
        SOAP_USERNAME="fixture",
        INDIA_RESIDENCY_VERIFIED="true",
        ENABLE_EVAL="false",
        GEMINI_MODEL="gemini-test",
    )
    command = [os.environ["COMPOSE_BIN"]] if "COMPOSE_BIN" in os.environ else ["docker", "compose"]
    command.extend(
        [
            "--env-file",
            "deploy/production.env.example",
            "-f",
            "docker-compose.yml",
            "-f",
            "compose.production.yml",
            "-p",
            "starr-check-" + secrets.token_hex(5),
        ]
    )

    def compose(*args, data=None):
        return subprocess.run(
            [*command, *args], input=data, check=True, cwd=ROOT, env=env, stdout=subprocess.PIPE
        ).stdout

    def db(*args, data=None):
        return compose("exec", "-T", "db", *args, data=data)

    try:
        compose("up", "-d", "--build", "--wait", "--wait-timeout", "120")
        with httpx.Client(
            base_url=origin,
            verify=ssl.create_default_context(cafile=str(cert)),
            trust_env=False,
            headers={"Origin": origin},
        ) as client:
            assert "strict-transport-security" in client.get("/").headers
            assert client.get("/api/claims").status_code == 401
            credentials = dict(user="test", password=password)
            assert (
                client.post(
                    "/api/session", json=credentials, headers={"Origin": "https://other.invalid"}
                ).status_code
                == 403
            )
            login = client.post("/api/session", json=credentials)
            assert login.status_code == 200 and "secure" in login.headers["set-cookie"].lower()
            assert client.get("/api/claims").json()["total"] == 0
            assert client.get("/api/eval/claims/example").status_code == 404
            assert client.delete("/api/session").status_code == 204
            assert client.get("/api/claims").status_code == 401
        print("HTTPS, login, origin, queue, evaluation isolation and logout passed")
        dump = db("pg_dump", "-Fc", "-U", "starrhealth", "starrhealth")
        db("createdb", "-U", "starrhealth", "restore_test")
        db("pg_restore", "--exit-on-error", "-U", "starrhealth", "-d", "restore_test", data=dump)
        assert (
            db(
                "psql",
                "-U",
                "starrhealth",
                "-d",
                "restore_test",
                "-Atc",
                "SELECT mode FROM deployment_identity",
            ).strip()
            == b"production"
        )
        print("Disposable backup and restore passed")
    finally:
        compose("down", "-v", "--remove-orphans")


if __name__ == "__main__":
    (ROOT / ".tools").mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=ROOT / ".tools") as folder:
        check(Path(folder))
