"""Fictional demo data only. Mirrors the deck's prototype: batch FX-DEMO-01, 12 reports, 8 distinct farms, 8 of 12 complete."""
import io
from datetime import date, timedelta

from PIL import Image, ImageDraw
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

import main as m

VILLAGES = [  # village-level points only, Chhatrapati Sambhajinagar district
    ("Paithan", "Paithan", 19.4759, 75.3856), ("Gangapur", "Gangapur", 19.6967, 75.0103),
    ("Vaijapur", "Vaijapur", 19.9266, 74.7277), ("Sillod", "Sillod", 20.3000, 75.6500),
    ("Kannad", "Kannad", 20.2700, 75.1300), ("Phulambri", "Phulambri", 20.1000, 75.4200),
    ("Khultabad", "Khultabad", 20.0060, 75.1900), ("Soegaon", "Soegaon", 20.5900, 75.6200),
    ("Bidkin", "Paithan", 19.7000, 75.3000), ("Karmad", "Chh. Sambhajinagar", 19.8700, 75.5000),
]


def img(label: str, color: str) -> bytes:
    im = Image.new("RGB", (640, 420), color)
    d = ImageDraw.Draw(im)
    d.rectangle([20, 20, 620, 400], outline="white", width=4)
    d.text((40, 180), f"FICTIONAL DEMO\n{label}", fill="white")
    b = io.BytesIO(); im.save(b, "PNG")
    return b.getvalue()


def seed_if_empty():
    s = m.SessionLocal()
    try:
        if not s.scalar(select(m.User.id)):
            _seed(s)
    except IntegrityError:
        s.rollback()  # another instance seeded at the same moment (unique farmer phone)
    finally:
        s.close()


def _seed(s):
    farmers = []
    for n, (v, t, la, ln) in enumerate(VILLAGES, 1):
        u = m.User(name=f"Demo Farmer {n} ({v})", role="farmer", phone=f"+91-90000-000{n:02d}",
                   village=v, taluka=t, district="Chhatrapati Sambhajinagar", lat=la, lng=ln)
        s.add(u); farmers.append(u)
    rev = m.User(name="Taluka Reviewer (demo)", role="reviewer", district="Chhatrapati Sambhajinagar")
    kvk = m.User(name="KVK Agri Expert (demo)", role="reviewer", district="Chhatrapati Sambhajinagar")
    s.add_all([rev, kvk]); s.flush()

    def purchase(f, batch, crop="cotton", product="Cotton Hybrid", dealer="Demo Agro Kendra", bill=True, packet=True):
        p = m.Purchase(farmer_id=f.id, crop=crop, company="DemoSeeds Pvt Ltd (fictional)", product=product,
                       variety="DS-Bt 101" if crop == "cotton" else "DS-Soya 7", batch_id=batch,
                       pack_date="2026-04-12", expiry_date="2027-04-11", dealer=dealer,
                       purchase_date="2026-05-28", quantity="450 g", price="864",
                       sources={"batch_id": "ocr", "company": "ocr", "product": "ocr", "variety": "ocr",
                                "pack_date": "ocr", "expiry_date": "ocr", "dealer": "user", "purchase_date": "user",
                                "quantity": "ocr", "price": "user", "crop": "user"})
        s.add(p); s.flush()
        m.audit(s, f, "purchase", p.id, "created", {"demo": True})
        if packet:
            m.store_file(s, f, "packet", "packet.png", "image/png", img(f"SEED PACKET  lot {batch}", "#1f5f3a"), purchase_id=p.id)
        if bill:
            m.store_file(s, f, "bill", "bill.png", "image/png", img("PURCHASE BILL", "#6b4f1d"), purchase_id=p.id)
        return p

    def incident(f, p, observed, crop="cotton", symptom="poor_germination", field=True, test=True, status="submitted"):
        i = m.Incident(farmer_id=f.id, purchase_id=p.id, crop=crop, symptom=symptom,
                       sowing_date=date(2026, 6, 10), observed_date=observed, area_acres=2.0,
                       description="Fictional demo report: patchy emergence across the plot.",
                       village=f.village, taluka=f.taluka, district=f.district, lat=f.lat, lng=f.lng,
                       consent_review=True, consent_aggregate=True, status=status)
        s.add(i); s.flush()
        m.audit(s, f, "incident", i.id, "submitted", {"demo": True})
        if field:
            m.store_file(s, f, "field", "field.png", "image/png", img("FIELD PHOTO", "#4a6b2a"), incident_id=i.id)
        if test:
            s.add(m.Observation(incident_id=i.id, day_after_sowing=7, seeds_sown=100, seeds_germinated=38,
                                note="SEEDSURE-TEST: 100 seeds, 4 rows"))
            m.audit(s, f, "incident", i.id, "observation_added", {"day_after_sowing": 7, "seeds_sown": 100, "seeds_germinated": 38})
        if status != "submitted":
            m.audit(s, rev, "incident", i.id, "status_changed",
                    {"from": "submitted", "to": status, "note": "Demo: report opened for review." if status == "under_review" else "Please add the purchase bill if available."})
        return i

    d0 = date(2026, 6, 20)
    f = farmers
    # Farms 1-4: two complete reports each (8 complete)
    for k in range(4):
        p = purchase(f[k], "FX-DEMO-01")
        incident(f[k], p, d0 + timedelta(days=k), status="under_review" if k == 0 else "submitted")
        incident(f[k], p, d0 + timedelta(days=k + 6))
    # Farms 5-8: one incomplete report each (4 incomplete)
    p = purchase(f[4], "FX-DEMO-01", bill=False)  # the deck's scenario: packet saved, bill missing
    incident(f[4], p, d0 + timedelta(days=12), status="info_requested")
    p = purchase(f[5], "FX-DEMO-01"); incident(f[5], p, d0 + timedelta(days=14), field=False)
    p = purchase(f[6], "FX-DEMO-01"); incident(f[6], p, d0 + timedelta(days=16), test=False)
    p = purchase(f[7], "FX-DEMO-01", dealer=""); incident(f[7], p, d0 + timedelta(days=18))
    # Not grouped: different batch/crop, and same batch far outside the 21-day window
    p = purchase(f[8], "SB-DEMO-07", crop="soybean", product="Soybean"); incident(f[8], p, date(2026, 7, 2), crop="soybean", symptom="seedling_death")
    p = purchase(f[9], "FX-DEMO-01"); incident(f[9], p, date(2026, 9, 15))
    s.commit()
