"""Stage only the files required for the public synthetic deployment."""

import argparse
import json
import re
from pathlib import Path
from shutil import copyfile
from tempfile import mkdtemp

ROOT = Path(__file__).resolve().parents[1]


def copy_files(source, dest, patterns):
    for pattern in patterns:
        for path in source.glob(pattern):
            if path.is_symlink() or not path.is_file():
                raise ValueError(f"Unexpected deployment input: {path.name}")
            target = dest / path.relative_to(source)
            target.parent.mkdir(parents=True, exist_ok=True)
            copyfile(path, target)


def railway(dest):
    source = ROOT / "backend"
    copy_files(source, dest, ["requirements.txt", "app/**/*.py", "app/**/*.sql"])
    policies = ROOT / "data/policies"
    for plan in ("smart", "family", "senior"):
        name = f"{plan}_policy_wording.pdf"
        if not (policies / name).is_file():
            raise FileNotFoundError(name)
        copy_files(policies, dest / "policies", [name])
    dockerfile = (source / "Dockerfile").read_text()
    build, marker, _ = dockerfile.partition("COPY tests tests")
    if not marker:
        raise ValueError("Review backend Dockerfile before staging")
    (dest / "Dockerfile").write_text(
        build
        + """COPY policies /policies
USER 10001
CMD ["sh", "-c", "exec uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000} --no-access-log --no-server-header"]
"""
    )


def vercel(dest, origin):
    if not re.fullmatch(r"https://[a-z0-9-]+\.up\.railway\.app", origin):
        raise ValueError("Expected the Railway API HTTPS origin without a trailing slash")
    source = ROOT / "frontend/dist"
    if not (source / "index.html").is_file():
        raise FileNotFoundError("Build the frontend first")
    copy_files(source, dest, ["index.html", "assets/*.js", "assets/*.css", "assets/*.woff*"])
    config = {
        "framework": None,
        "rewrites": [
            {"source": path, "destination": origin + path} for path in ("/api/:path*", "/health")
        ],
        "headers": [
            {
                "source": "/(.*)",
                "headers": [
                    {"key": "Cache-Control", "value": "no-store"},
                    {"key": "X-Frame-Options", "value": "DENY"},
                    {"key": "X-Content-Type-Options", "value": "nosniff"},
                    {"key": "Referrer-Policy", "value": "no-referrer"},
                ],
            }
        ],
    }
    (dest / "vercel.json").write_text(json.dumps(config, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--vercel", metavar="RAILWAY_API_ORIGIN")
    args = parser.parse_args()
    tools = ROOT / ".tools"
    tools.mkdir(exist_ok=True)
    bundle = Path(mkdtemp(prefix="starr-cloud-", dir=tools))
    if args.vercel:
        vercel(bundle, args.vercel)
    else:
        railway(bundle)
    print(bundle)
