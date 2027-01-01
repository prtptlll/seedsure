"""SEEDSURE API — FastAPI + Pydantic. Roles are checked on the server for every endpoint."""
import hashlib
import hmac
import os
import secrets
import time
import uuid
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Literal, Optional

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field as PField
from sqlalchemy import (JSON, Boolean, Column, Date, DateTime, Float, ForeignKey, Integer, LargeBinary, String, Text,
                        create_engine, select)
from sqlalchemy.orm import deferred
from sqlalchemy.pool import NullPool
from sqlalchemy.orm import Session, declarative_base, sessionmaker

from clustering import cluster_incidents

BASE = Path(__file__).parent
# PostgreSQL in production (DATABASE_URL / POSTGRES_URL from the host); SQLite locally.
# On serverless hosts only /tmp is writable, so the SQLite fallback goes there.
_default_sqlite = "sqlite:////tmp/seedsure.db" if os.getenv("VERCEL") else f"sqlite:///{BASE / 'seedsure.db'}"
DATABASE_URL = os.getenv("DATABASE_URL") or os.getenv("POSTGRES_URL") or _default_sqlite
DATABASE_URL = DATABASE_URL.replace("postgres://", "postgresql+psycopg://", 1).replace("postgresql://", "postgresql+psycopg://", 1)
# Must be identical on every instance, or signed links break between requests.
SIGNING_KEY = (os.getenv("SIGNING_KEY") or hashlib.sha256(("seedsure-links|" + DATABASE_URL).encode()).hexdigest()).encode()
LINK_TTL = 300

if DATABASE_URL.startswith("sqlite"):
    engine = create_engine(DATABASE_URL, connect_args={"check_same_thread": False})
else:
    # Serverless + Neon pooler: no pool held in frozen instances, no server-side prepared statements.
    engine = create_engine(DATABASE_URL, poolclass=NullPool, connect_args={"prepare_threshold": None})
SessionLocal = sessionmaker(engine, expire_on_commit=False)
Base = declarative_base()
now = lambda: datetime.now(timezone.utc)

STATUSES = ["submitted", "under_review", "info_requested", "referred_for_inspection", "closed"]
SYMPTOMS = ["poor_germination", "seedling_death", "off_type_plants", "poor_flowering", "low_boll_or_pod_set", "other"]
SourceTag = Literal["user", "ocr", "partner", "official"]


class User(Base):
    __tablename__ = "users"
    id = Column(Integer, primary_key=True)
    name = Column(String, nullable=False)
    role = Column(String, nullable=False)  # farmer | reviewer
    phone = Column(String, unique=True)  # also stops two cold starts seeding twice
    village = Column(String); taluka = Column(String); district = Column(String)
    lat = Column(Float); lng = Column(Float)


class AuthToken(Base):
    __tablename__ = "tokens"
    token = Column(String, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"))


class Purchase(Base):
    __tablename__ = "purchases"
    id = Column(Integer, primary_key=True)
    client_id = Column(String, unique=True)  # idempotent offline sync
    farmer_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    crop = Column(String); company = Column(String); product = Column(String); variety = Column(String)
    batch_id = Column(String)  # stored as text exactly as confirmed
    pack_date = Column(String); expiry_date = Column(String)
    dealer = Column(String); purchase_date = Column(String); quantity = Column(String); price = Column(String)
    sources = Column(JSON, default=dict)  # field -> user|ocr|partner|official
    ocr_raw = Column(Text)
    version = Column(Integer, default=1)
    created_at = Column(DateTime(timezone=True), default=now)


class Incident(Base):
    __tablename__ = "incidents"
    id = Column(Integer, primary_key=True)
    client_id = Column(String, unique=True)
    farmer_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    purchase_id = Column(Integer, ForeignKey("purchases.id"))
    crop = Column(String); symptom = Column(String)
    sowing_date = Column(Date); observed_date = Column(Date)
    area_acres = Column(Float); description = Column(Text)
    village = Column(String); taluka = Column(String); district = Column(String)
    lat = Column(Float); lng = Column(Float)  # village-level only
    consent_review = Column(Boolean, default=True)
    consent_aggregate = Column(Boolean, default=False)
    status = Column(String, default="submitted")
    version = Column(Integer, default=1)
    created_at = Column(DateTime(timezone=True), default=now)


class Observation(Base):
    """SEEDSURE-TEST: structured germination observations."""
    __tablename__ = "observations"
    id = Column(Integer, primary_key=True)
    incident_id = Column(Integer, ForeignKey("incidents.id"), nullable=False)
    day_after_sowing = Column(Integer); seeds_sown = Column(Integer); seeds_germinated = Column(Integer)
    note = Column(Text)
    created_at = Column(DateTime(timezone=True), default=now)


class EvidenceFile(Base):
    __tablename__ = "files"
    id = Column(Integer, primary_key=True)
    owner_id = Column(Integer, ForeignKey("users.id"))
    purchase_id = Column(Integer, ForeignKey("purchases.id"))
    incident_id = Column(Integer, ForeignKey("incidents.id"))
    kind = Column(String)  # packet | bill | field
    filename = Column(String); mime = Column(String)
    size = Column(Integer); sha256 = Column(String)
    # Original bytes kept unchanged in private storage (the DB); served only via signed links.
    data = deferred(Column(LargeBinary))
    created_at = Column(DateTime(timezone=True), default=now)


class AuditEvent(Base):
    """Append-only. Corrections add new events; nothing is updated or deleted."""
    __tablename__ = "audit_events"
    id = Column(Integer, primary_key=True)
    ts = Column(DateTime(timezone=True), default=now)
    actor_id = Column(Integer); actor_role = Column(String)
    entity = Column(String); entity_id = Column(Integer)
    action = Column(String); data = Column(JSON)


def init_db():
    Base.metadata.create_all(engine)
    with engine.begin() as c:
        if DATABASE_URL.startswith("sqlite"):
            for op in ("UPDATE", "DELETE"):
                c.exec_driver_sql(f"CREATE TRIGGER IF NOT EXISTS audit_no_{op.lower()} BEFORE {op} ON audit_events "
                                  "BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;")
        else:
            c.exec_driver_sql("CREATE OR REPLACE FUNCTION audit_block() RETURNS trigger AS $$ BEGIN "
                              "RAISE EXCEPTION 'audit log is append-only'; END $$ LANGUAGE plpgsql")
            c.exec_driver_sql("CREATE OR REPLACE TRIGGER audit_no_change BEFORE UPDATE OR DELETE ON audit_events "
                              "FOR EACH ROW EXECUTE FUNCTION audit_block()")


_ready = False


def ensure_ready():
    # Lazy, once per process: serverless hosts may not send ASGI startup events.
    global _ready
    if not _ready:
        init_db()
        from seed import seed_if_empty
        seed_if_empty()
        _ready = True


def db():
    ensure_ready()
    s = SessionLocal()
    try:
        yield s
    finally:
        s.close()


def audit(s: Session, actor: Optional[User], entity: str, entity_id: int, action: str, data: dict | None = None):
    s.add(AuditEvent(actor_id=actor.id if actor else None, actor_role=actor.role if actor else "system",
                     entity=entity, entity_id=entity_id, action=action, data=data or {}))


def row(o) -> dict:
    d = {c.name: getattr(o, c.name) for c in o.__table__.columns if not (o.__tablename__ == "files" and c.name == "data")}  # never send raw file bytes
    return {k: (v.isoformat() if isinstance(v, (date, datetime)) else v) for k, v in d.items()}


# ---------- auth ----------
def current_user(authorization: str = Header(None), s: Session = Depends(db)) -> User:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, "Sign in required")
    t = s.get(AuthToken, authorization[7:])
    if not t:
        raise HTTPException(401, "Session expired")
    return s.get(User, t.user_id)


def reviewer(u: User = Depends(current_user)) -> User:
    if u.role != "reviewer":
        raise HTTPException(403, "Reviewer role required")
    return u


app = FastAPI(title="SEEDSURE API")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])



@app.get("/api/auth/demo-users")
def demo_users(s: Session = Depends(db)):
    # shortcut: demo sign-in by picking a seeded user; replace with managed auth (OTP/SSO) before pilot.
    return [row(u) for u in s.scalars(select(User).order_by(User.role, User.id))]


class LoginIn(BaseModel):
    user_id: int


@app.post("/api/auth/login")
def login(body: LoginIn, s: Session = Depends(db)):
    u = s.get(User, body.user_id)
    if not u:
        raise HTTPException(404, "Unknown user")
    tok = secrets.token_urlsafe(32)
    s.add(AuthToken(token=tok, user_id=u.id)); s.commit()
    return {"token": tok, "user": row(u)}


@app.get("/api/me")
def me(u: User = Depends(current_user)):
    return row(u)


# ---------- purchases (evidence vault) ----------
class PurchaseIn(BaseModel):
    client_id: Optional[str] = None
    crop: str = PField("", max_length=60)
    company: str = PField("", max_length=120)
    product: str = PField("", max_length=120)
    variety: str = PField("", max_length=120)
    batch_id: str = PField("", max_length=60)
    pack_date: str = PField("", max_length=20)
    expiry_date: str = PField("", max_length=20)
    dealer: str = PField("", max_length=160)
    purchase_date: str = PField("", max_length=20)
    quantity: str = PField("", max_length=40)
    price: str = PField("", max_length=40)
    sources: dict[str, SourceTag] = {}
    ocr_raw: str = PField("", max_length=20000)
    base_version: Optional[int] = None


PURCHASE_FIELDS = ["crop", "company", "product", "variety", "batch_id", "pack_date", "expiry_date", "dealer",
                   "purchase_date", "quantity", "price"]


def files_for(s: Session, **kw) -> list[EvidenceFile]:
    q = select(EvidenceFile)
    for k, v in kw.items():
        q = q.where(getattr(EvidenceFile, k) == v)
    return list(s.scalars(q))


def purchase_missing(s: Session, p: Purchase) -> list[str]:
    kinds = {f.kind for f in files_for(s, purchase_id=p.id)}
    miss = [k for k in ("packet", "bill") if k not in kinds]
    miss += [f for f in ("batch_id", "purchase_date", "dealer") if not getattr(p, f)]
    return miss


def purchase_out(s: Session, p: Purchase) -> dict:
    return {**row(p), "files": [row(f) for f in files_for(s, purchase_id=p.id)], "missing": purchase_missing(s, p)}


def own_purchase(s: Session, u: User, pid: int) -> Purchase:
    p = s.get(Purchase, pid)
    if not p or (u.role == "farmer" and p.farmer_id != u.id):
        raise HTTPException(404, "Purchase not found")
    return p


@app.get("/api/purchases")
def list_purchases(u: User = Depends(current_user), s: Session = Depends(db)):
    ps = s.scalars(select(Purchase).where(Purchase.farmer_id == u.id).order_by(Purchase.id.desc()))
    return [purchase_out(s, p) for p in ps]


@app.post("/api/purchases")
def create_purchase(body: PurchaseIn, u: User = Depends(current_user), s: Session = Depends(db)):
    if u.role != "farmer":
        raise HTTPException(403, "Only farmers record purchases")
    if body.client_id:
        existing = s.scalar(select(Purchase).where(Purchase.client_id == body.client_id))
        if existing:
            return purchase_out(s, existing)
    p = Purchase(farmer_id=u.id, client_id=body.client_id, **body.model_dump(include=set(PURCHASE_FIELDS)),
                 sources={f: body.sources.get(f, "user") for f in PURCHASE_FIELDS if getattr(body, f)},
                 ocr_raw=body.ocr_raw)
    s.add(p); s.flush()
    audit(s, u, "purchase", p.id, "created", {"fields": body.model_dump(include=set(PURCHASE_FIELDS)), "sources": p.sources})
    s.commit()
    return purchase_out(s, p)


@app.get("/api/purchases/{pid}")
def get_purchase(pid: int, u: User = Depends(current_user), s: Session = Depends(db)):
    return purchase_out(s, own_purchase(s, u, pid))


@app.put("/api/purchases/{pid}")
def update_purchase(pid: int, body: PurchaseIn, u: User = Depends(current_user), s: Session = Depends(db)):
    p = own_purchase(s, u, pid)
    if u.role != "farmer":
        raise HTTPException(403, "Only the farmer can correct their purchase")
    if body.base_version is not None and body.base_version != p.version:
        # Offline edit made against an older copy: show the conflict, never overwrite.
        raise HTTPException(409, {"message": "This record changed since your draft", "server": purchase_out(s, p)})
    changes = {}
    for f in PURCHASE_FIELDS:
        new = getattr(body, f)
        if new != (getattr(p, f) or ""):
            changes[f] = {"from": getattr(p, f), "to": new, "source": body.sources.get(f, "user")}
            setattr(p, f, new)
    if changes:
        p.sources = {**(p.sources or {}), **{f: c["source"] for f, c in changes.items()}}
        p.version += 1
        audit(s, u, "purchase", p.id, "corrected", changes)
    s.commit()
    return purchase_out(s, p)


# ---------- evidence files ----------
ALLOWED_MIME = {"image/jpeg", "image/png", "image/webp", "application/pdf"}
MAX_BYTES = 4 * 1024 * 1024  # serverless request bodies cap at ~4.5 MB; the app shrinks larger photos first


def store_file(s: Session, owner: User, kind: str, filename: str, mime: str, data: bytes,
               purchase_id=None, incident_id=None) -> EvidenceFile:
    f = EvidenceFile(owner_id=owner.id, kind=kind, filename=filename[:200], data=data, mime=mime, size=len(data),
                     sha256=hashlib.sha256(data).hexdigest(), purchase_id=purchase_id, incident_id=incident_id)
    s.add(f); s.flush()
    audit(s, owner, "file", f.id, "uploaded", {"kind": kind, "sha256": f.sha256, "purchase_id": purchase_id, "incident_id": incident_id})
    return f


@app.post("/api/files")
async def upload(kind: Literal["packet", "bill", "field"] = Form(...), purchase_id: Optional[int] = Form(None),
                 incident_id: Optional[int] = Form(None), file: UploadFile = File(...),
                 u: User = Depends(current_user), s: Session = Depends(db)):
    if (file.content_type or "") not in ALLOWED_MIME:
        raise HTTPException(415, "Only JPEG, PNG, WebP or PDF")
    data = await file.read()
    if len(data) > MAX_BYTES:
        raise HTTPException(413, "File larger than 4 MB")
    if purchase_id:
        own_purchase(s, u, purchase_id)
    if incident_id:
        own_incident(s, u, incident_id)
    f = store_file(s, u, kind, file.filename or "upload", file.content_type, data, purchase_id, incident_id)
    s.commit()
    return row(f)


def sign(fid: int, exp: int) -> str:
    return hmac.new(SIGNING_KEY, f"{fid}:{exp}".encode(), hashlib.sha256).hexdigest()


def can_see_file(s: Session, u: User, f: EvidenceFile) -> bool:
    if f.owner_id == u.id:
        return True
    if u.role == "reviewer" and f.incident_id:
        return bool(s.get(Incident, f.incident_id).consent_review)
    if u.role == "reviewer" and f.purchase_id:
        return bool(s.scalar(select(Incident).where(Incident.purchase_id == f.purchase_id, Incident.consent_review == True)))  # noqa: E712
    return False


@app.get("/api/files/{fid}/link")
def file_link(fid: int, u: User = Depends(current_user), s: Session = Depends(db)):
    f = s.get(EvidenceFile, fid)
    if not f or not can_see_file(s, u, f):
        raise HTTPException(404, "File not found")
    exp = int(time.time()) + LINK_TTL
    return {"url": f"/api/files/{fid}/raw?exp={exp}&sig={sign(fid, exp)}", "expires": exp}


@app.get("/api/files/{fid}/raw")
def file_raw(fid: int, exp: int, sig: str, s: Session = Depends(db)):
    if exp < time.time() or not hmac.compare_digest(sig, sign(fid, exp)):
        raise HTTPException(403, "Link expired or invalid")
    f = s.get(EvidenceFile, fid)
    if not f:
        raise HTTPException(404)
    return Response(f.data, media_type=f.mime, headers={"Cache-Control": "private, no-store"})


# ---------- incidents ----------
class IncidentIn(BaseModel):
    client_id: Optional[str] = None
    purchase_id: Optional[int] = None
    crop: str = PField(..., min_length=1, max_length=60)
    symptom: Literal[tuple(SYMPTOMS)]  # type: ignore[valid-type]
    sowing_date: Optional[date] = None
    observed_date: date
    area_acres: Optional[float] = PField(None, ge=0, le=1000)
    description: str = PField("", max_length=4000)
    consent_review: bool = True
    consent_aggregate: bool = False


def own_incident(s: Session, u: User, iid: int) -> Incident:
    i = s.get(Incident, iid)
    if not i or (u.role == "farmer" and i.farmer_id != u.id) or (u.role == "reviewer" and not i.consent_review):
        raise HTTPException(404, "Report not found")
    return i


def evidence_checklist(s: Session, i: Incident) -> dict:
    p = s.get(Purchase, i.purchase_id) if i.purchase_id else None
    pk = {f.kind for f in files_for(s, purchase_id=p.id)} if p else set()
    ik = {f.kind for f in files_for(s, incident_id=i.id)}
    obs = s.scalar(select(Observation.id).where(Observation.incident_id == i.id))
    # Items the taluka complaint committee checks at inspection.
    return {
        "purchase_linked": p is not None,
        "bill_photo": "bill" in pk,
        "packet_photo": "packet" in pk,
        "batch_id": bool(p and p.batch_id),
        "purchase_date": bool(p and p.purchase_date),
        "dealer": bool(p and p.dealer),
        "field_photo": "field" in ik,
        "sowing_date": i.sowing_date is not None,
        "seedsure_test": obs is not None,
    }


def is_complete(chk: dict) -> bool:
    return all(chk.values())


def incident_out(s: Session, i: Incident, u: User, full=False) -> dict:
    chk = evidence_checklist(s, i)
    p = s.get(Purchase, i.purchase_id) if i.purchase_id else None
    farmer = s.get(User, i.farmer_id)
    d = {**row(i), "batch_id": p.batch_id if p else None, "evidence": chk, "evidence_complete": is_complete(chk),
         "farmer_name": farmer.name}
    if full:
        d["purchase"] = purchase_out(s, p) if p else None
        d["files"] = [row(f) for f in files_for(s, incident_id=i.id)]
        d["observations"] = [row(o) for o in s.scalars(select(Observation).where(Observation.incident_id == i.id).order_by(Observation.day_after_sowing))]
        d["timeline"] = [row(e) for e in s.scalars(select(AuditEvent).where(AuditEvent.entity == "incident", AuditEvent.entity_id == i.id).order_by(AuditEvent.id))]
    return d


@app.get("/api/incidents")
def list_incidents(u: User = Depends(current_user), s: Session = Depends(db)):
    q = select(Incident).order_by(Incident.id.desc())
    q = q.where(Incident.farmer_id == u.id) if u.role == "farmer" else q.where(Incident.consent_review == True)  # noqa: E712
    return [incident_out(s, i, u) for i in s.scalars(q)]


@app.post("/api/incidents")
def create_incident(body: IncidentIn, u: User = Depends(current_user), s: Session = Depends(db)):
    if u.role != "farmer":
        raise HTTPException(403, "Only farmers submit reports")
    if body.client_id:
        ex = s.scalar(select(Incident).where(Incident.client_id == body.client_id))
        if ex:
            return incident_out(s, ex, u, full=True)
    if body.purchase_id:
        own_purchase(s, u, body.purchase_id)
    i = Incident(farmer_id=u.id, village=u.village, taluka=u.taluka, district=u.district, lat=u.lat, lng=u.lng,
                 **body.model_dump())
    s.add(i); s.flush()
    audit(s, u, "incident", i.id, "submitted", body.model_dump(mode="json", exclude={"client_id"}))
    s.commit()
    return incident_out(s, i, u, full=True)


@app.get("/api/incidents/{iid}")
def get_incident(iid: int, u: User = Depends(current_user), s: Session = Depends(db)):
    return incident_out(s, own_incident(s, u, iid), u, full=True)


class ConsentIn(BaseModel):
    consent_review: bool
    consent_aggregate: bool


@app.put("/api/incidents/{iid}/consent")
def set_consent(iid: int, body: ConsentIn, u: User = Depends(current_user), s: Session = Depends(db)):
    i = own_incident(s, u, iid)
    if i.farmer_id != u.id:
        raise HTTPException(403, "Only the farmer controls consent")
    i.consent_review, i.consent_aggregate = body.consent_review, body.consent_aggregate
    audit(s, u, "incident", i.id, "consent_changed", body.model_dump())
    s.commit()
    return incident_out(s, i, u, full=True)


class ObservationIn(BaseModel):
    day_after_sowing: int = PField(..., ge=0, le=365)
    seeds_sown: int = PField(..., ge=1, le=100000)
    seeds_germinated: int = PField(..., ge=0, le=100000)
    note: str = PField("", max_length=1000)


@app.post("/api/incidents/{iid}/observations")
def add_observation(iid: int, body: ObservationIn, u: User = Depends(current_user), s: Session = Depends(db)):
    i = own_incident(s, u, iid)
    if i.farmer_id != u.id:
        raise HTTPException(403, "Only the farmer adds observations")
    if body.seeds_germinated > body.seeds_sown:
        raise HTTPException(422, "Germinated cannot exceed sown")
    o = Observation(incident_id=i.id, **body.model_dump())
    s.add(o); s.flush()
    audit(s, u, "incident", i.id, "observation_added", body.model_dump())
    s.commit()
    return incident_out(s, i, u, full=True)


class NoteIn(BaseModel):
    note: str = PField(..., min_length=1, max_length=2000)


@app.post("/api/incidents/{iid}/respond")
def farmer_respond(iid: int, body: NoteIn, u: User = Depends(current_user), s: Session = Depends(db)):
    i = own_incident(s, u, iid)
    if i.farmer_id != u.id:
        raise HTTPException(403)
    audit(s, u, "incident", i.id, "farmer_response", {"note": body.note})
    s.commit()
    return incident_out(s, i, u, full=True)


@app.get("/api/incidents/{iid}/pack.pdf")
def complaint_pack(iid: int, u: User = Depends(current_user), s: Session = Depends(db)):
    from pack import build_pack
    i = own_incident(s, u, iid)
    data = incident_out(s, i, u, full=True)
    cl = next((c for c in clusters_for(s) if i.id in c["incident_ids"]), None)
    ids = [f["id"] for f in data["files"] + (data["purchase"]["files"] if data["purchase"] else [])]
    blobs = {f.id: f.data for f in s.scalars(select(EvidenceFile).where(EvidenceFile.id.in_(ids)))} if ids else {}
    pdf = build_pack(data, s.get(User, i.farmer_id), cl, blobs)
    audit(s, u, "incident", i.id, "complaint_pack_generated", {"by_role": u.role})
    s.commit()
    return Response(pdf, media_type="application/pdf",
                    headers={"Content-Disposition": f'attachment; filename="SEEDSURE-complaint-{i.id}.pdf"'})


# ---------- reviewer ----------
def clusters_for(s: Session) -> list[dict]:
    items = []
    for i in s.scalars(select(Incident).where(Incident.consent_review == True)):  # noqa: E712
        p = s.get(Purchase, i.purchase_id) if i.purchase_id else None
        items.append(dict(id=i.id, farm_id=i.farmer_id, batch=p.batch_id if p else None, crop=i.crop, symptom=i.symptom,
                          observed_date=i.observed_date, evidence_complete=is_complete(evidence_checklist(s, i)),
                          village=i.village, lat=i.lat, lng=i.lng))
    return cluster_incidents(items)


@app.get("/api/review/clusters")
def review_clusters(u: User = Depends(reviewer), s: Session = Depends(db)):
    return clusters_for(s)


class StatusIn(BaseModel):
    status: Literal[tuple(STATUSES)]  # type: ignore[valid-type]
    note: str = PField("", max_length=2000)


@app.post("/api/review/incidents/{iid}/status")
def set_status(iid: int, body: StatusIn, u: User = Depends(reviewer), s: Session = Depends(db)):
    i = own_incident(s, u, iid)
    if body.status == "info_requested" and not body.note.strip():
        raise HTTPException(422, "Say what information is needed")
    prev, i.status = i.status, body.status
    i.version += 1
    audit(s, u, "incident", i.id, "status_changed", {"from": prev, "to": body.status, "note": body.note})
    s.commit()
    return incident_out(s, i, u, full=True)


@app.get("/api/audit")
def audit_log(entity: Optional[str] = None, entity_id: Optional[int] = None, u: User = Depends(reviewer), s: Session = Depends(db)):
    q = select(AuditEvent).order_by(AuditEvent.id.desc()).limit(300)
    if entity:
        q = q.where(AuditEvent.entity == entity)
    if entity_id:
        q = q.where(AuditEvent.entity_id == entity_id)
    return [row(e) for e in s.scalars(q)]


@app.get("/api/aggregate")
def aggregate(u: User = Depends(reviewer), s: Session = Depends(db)):
    """Consented, aggregate-only view for institutions: counts by district/crop/symptom, no names."""
    out: dict[tuple, int] = {}
    for i in s.scalars(select(Incident).where(Incident.consent_aggregate == True)):  # noqa: E712
        k = (i.district, i.crop, i.symptom)
        out[k] = out.get(k, 0) + 1
    return [{"district": k[0], "crop": k[1], "symptom": k[2], "reports": v} for k, v in sorted(out.items())]
