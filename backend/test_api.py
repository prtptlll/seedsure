import os
import tempfile

os.environ["DATABASE_URL"] = f"sqlite:///{tempfile.mkdtemp()}/t.db"
import pytest
import sqlalchemy
from fastapi.testclient import TestClient
import main


@pytest.fixture(scope="module")
def c():
    with TestClient(main.app) as client:
        yield client


def login(c, role, idx=0):
    u = [x for x in c.get("/api/auth/demo-users").json() if x["role"] == role][idx]
    return {"Authorization": "Bearer " + c.post("/api/auth/login", json={"user_id": u["id"]}).json()["token"]}


def test_seeded_cluster_matches_deck(c):
    cl = c.get("/api/review/clusters", headers=login(c, "reviewer")).json()
    top = cl[0]
    assert (top["batch"], top["reports"], top["distinct_farms"], top["evidence_complete"]) == ("FX-DEMO-01", 12, 8, 8)
    assert len(cl) == 1  # soybean single and the September report are not grouped


def test_farmer_flow_roles_conflict_and_pdf(c):
    f, f2, r = login(c, "farmer"), login(c, "farmer", 1), login(c, "reviewer")
    assert c.get("/api/review/clusters", headers=f).status_code == 403
    p = c.post("/api/purchases", json={"client_id": "x1", "crop": "cotton", "batch_id": "A17-0423", "sources": {"batch_id": "ocr"}}, headers=f).json()
    assert c.post("/api/purchases", json={"client_id": "x1", "crop": "cotton"}, headers=f).json()["id"] == p["id"]  # idempotent sync
    assert "bill" in p["missing"] and p["sources"]["batch_id"] == "ocr"
    assert c.get(f"/api/purchases/{p['id']}", headers=f2).status_code == 404
    c.put(f"/api/purchases/{p['id']}", json={"crop": "cotton", "batch_id": "A17-0428", "base_version": 1}, headers=f)
    stale = c.put(f"/api/purchases/{p['id']}", json={"crop": "cotton", "batch_id": "ZZZ", "base_version": 1}, headers=f)
    assert stale.status_code == 409 and stale.json()["detail"]["server"]["batch_id"] == "A17-0428"
    up = c.post("/api/files", data={"kind": "bill", "purchase_id": p["id"]}, files={"file": ("b.png", b"\x89PNG fake", "image/png")}, headers=f).json()
    link = c.get(f"/api/files/{up['id']}/link", headers=f).json()["url"]
    assert c.get(link).content == b"\x89PNG fake"
    assert c.get(link.replace("sig=", "sig=0")).status_code == 403
    i = c.post("/api/incidents", json={"purchase_id": p["id"], "crop": "cotton", "symptom": "poor_germination", "observed_date": "2026-07-01"}, headers=f).json()
    assert c.post(f"/api/incidents/{i['id']}/observations", json={"day_after_sowing": 7, "seeds_sown": 10, "seeds_germinated": 11}, headers=f).status_code == 422
    assert c.post(f"/api/review/incidents/{i['id']}/status", json={"status": "info_requested"}, headers=r).status_code == 422
    c.post(f"/api/review/incidents/{i['id']}/status", json={"status": "under_review", "note": "ok"}, headers=r)
    tl = c.get(f"/api/incidents/{i['id']}", headers=f).json()["timeline"]
    assert [e["action"] for e in tl] == ["submitted", "status_changed"]
    pdf = c.get(f"/api/incidents/{i['id']}/pack.pdf", headers=f)
    assert pdf.content[:4] == b"%PDF"
    c.put(f"/api/incidents/{i['id']}/consent", json={"consent_review": False, "consent_aggregate": False}, headers=f)
    assert c.get(f"/api/incidents/{i['id']}", headers=r).status_code == 404  # consent withdrawn hides it from reviewers


def test_audit_is_append_only(c):
    with pytest.raises(sqlalchemy.exc.DatabaseError):
        with main.engine.begin() as conn:
            conn.exec_driver_sql("DELETE FROM audit_events")
