"""Check the anonymous public demo, optionally submitting a synthetic test packet."""

import argparse
from time import monotonic, sleep
from urllib.parse import urlsplit

import httpx


def check(base, packet):
    origin = urlsplit(base)
    if (
        origin.scheme != "https"
        or not origin.hostname
        or origin.path
        or origin.query
        or origin.fragment
    ):
        raise ValueError("Expected HTTPS origin without trailing slash")
    with httpx.Client(base_url=base, timeout=90) as client:
        home = client.get("/").raise_for_status()
        assert "Claims queue · Starr Health" in home.text
        assert client.get("/health").raise_for_status().json()["status"] == "healthy"
        assert client.get("/api/session").raise_for_status().json()["role"] == "demo"
        client.get("/api/claims").raise_for_status()
        assert client.get("/api/eval/claims/probe-unsubmitted").status_code == 404
        print("Workbench, database and anonymous queue passed")
        if not packet:
            return
        response = client.post("/api/eval/claims", json=packet).raise_for_status()
        assert response.status_code == 202
        path = response.json()["status_url"]
        assert path == "/api/eval/claims/" + packet["claim_id"]
        deadline = monotonic() + 420
        while monotonic() < deadline:
            data = client.get(path).raise_for_status().json()
            if data["status"] == "ready":
                result = data["result"]
                assert result["decision"] in {"approve", "partial", "reject", "query"}
                assert result["claim_type"] in {"inpatient", "daycare"}
                assert isinstance(result["payable_amount"], (int, float))
                assert isinstance(result["fraud_flags"], list)
                assert {
                    "patient_name",
                    "admission_date",
                    "discharge_date",
                    "diagnosis",
                    "total_billed",
                } <= result["fields"].keys()
                print("Evaluation returned ready with all required fields")
                return
            if data["status"] not in {"queued", "processing"}:
                raise RuntimeError("Evaluation failed")
            sleep(4)
        raise TimeoutError("Evaluation did not finish in seven minutes")


if __name__ == "__main__":
    import json
    from pathlib import Path

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("origin")
    parser.add_argument("--packet", type=Path, help="JSON with public synthetic file URLs")
    args = parser.parse_args()
    check(args.origin, json.loads(args.packet.read_text()) if args.packet else None)
