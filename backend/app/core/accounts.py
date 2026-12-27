"""Offline provisioning for the single-instance pilot."""

import argparse
import getpass
import json
import os
import re
from pathlib import Path

from argon2 import PasswordHasher

ROLES = ("officer", "auditor")
HASHER = PasswordHasher()


def load_accounts(path):
    records = json.loads(Path(path).read_text())
    if not isinstance(records, dict) or not records:
        raise RuntimeError("No production accounts")
    for user, record in records.items():
        if (
            not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", user)
            or record["role"] not in ROLES
            or not record["hash"].startswith("$argon2id$")
        ):
            raise RuntimeError("Invalid account file")
    return records


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", type=Path)
    parser.add_argument("user")
    parser.add_argument("role", choices=ROLES)
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", args.user):
        parser.error("Invalid officer ID")
    accounts = load_accounts(args.path) if args.path.exists() else {}
    password = getpass.getpass("New passphrase (at least 15 characters): ")
    if not 15 <= len(password) <= 256 or password != getpass.getpass("Confirm passphrase: "):
        parser.error("Invalid or mismatched passphrase")
    accounts[args.user] = dict(role=args.role, hash=HASHER.hash(password))
    os.umask(0o077)
    tmp = args.path.with_suffix(".tmp")
    with tmp.open("x") as stream:
        json.dump(accounts, stream)
    tmp.replace(args.path)


if __name__ == "__main__":
    main()
