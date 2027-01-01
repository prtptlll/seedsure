"""Complaint pack PDF: organised evidence for the taluka complaint committee. Never a verdict."""
from datetime import datetime
import io

from fpdf import FPDF

CHECK_LABELS = {
    "purchase_linked": "Seed purchase linked", "bill_photo": "Purchase bill / receipt", "packet_photo": "Seed packet photo",
    "batch_id": "Lot / batch number", "purchase_date": "Purchase date", "dealer": "Dealer name",
    "field_photo": "Field photo", "sowing_date": "Sowing date", "seedsure_test": "SEEDSURE-TEST germination observation",
}


def t(v) -> str:
    # Core PDF fonts are Latin-1; Marathi/Hindi text is kept in the app and audit log.
    return str("" if v is None else v).encode("latin-1", "replace").decode("latin-1")


def build_pack(inc: dict, farmer, cluster: dict | None, blobs: dict[int, bytes]) -> bytes:
    pdf = FPDF()
    pdf.set_auto_page_break(True, 15)
    pdf.add_page()
    mc = lambda *a, **k: pdf.multi_cell(*a, new_x="LMARGIN", new_y="NEXT", **k)
    pdf.set_font("Helvetica", "B", 18); pdf.cell(0, 10, "SEEDSURE - Complaint Evidence Pack", new_x="LMARGIN", new_y="NEXT")
    pdf.set_font("Helvetica", "", 9)
    mc(0, 5, t(f"Report #{inc['id']}  |  Generated {datetime.now():%Y-%m-%d %H:%M}  |  Status: {inc['status'].replace('_', ' ')}"))
    pdf.set_fill_color(255, 244, 214)
    mc(0, 5, "This pack organises evidence submitted by the farmer for qualified human review. It is not a finding "
                         "of fault. Official findings come only from authorised processes.", fill=True)
    pdf.ln(2)

    def h(txt):
        pdf.ln(2); pdf.set_font("Helvetica", "B", 12); pdf.cell(0, 7, t(txt), new_x="LMARGIN", new_y="NEXT"); pdf.set_font("Helvetica", "", 10)

    def kv(k, v, src=None):
        pdf.set_font("Helvetica", "B", 10); pdf.cell(55, 6, t(k))
        pdf.set_font("Helvetica", "", 10); pdf.cell(0, 6, t(f"{v or '-'}" + (f"   [{src}]" if src else "")), new_x="LMARGIN", new_y="NEXT")

    h("1. Farmer")
    kv("Name", farmer.name); kv("Village / Taluka", f"{farmer.village} / {farmer.taluka}"); kv("District", farmer.district)

    h("2. Evidence checklist (items checked at inspection)")
    for k, ok in inc["evidence"].items():
        kv(("[x] " if ok else "[ ] ") + CHECK_LABELS.get(k, k), "present" if ok else "MISSING")

    p = inc.get("purchase")
    h("3. Seed purchase (field source in brackets)")
    if p:
        src = p.get("sources") or {}
        for f, label in [("company", "Company"), ("product", "Product"), ("variety", "Variety"), ("batch_id", "Lot / batch"),
                         ("pack_date", "Packing date"), ("expiry_date", "Valid until"), ("quantity", "Quantity"),
                         ("price", "Price (Rs)"), ("dealer", "Dealer"), ("purchase_date", "Purchase date")]:
            kv(label, p.get(f), src.get(f))
    else:
        pdf.cell(0, 6, "No purchase linked.", new_x="LMARGIN", new_y="NEXT")

    h("4. Crop incident")
    kv("Crop", inc["crop"]); kv("Symptom", inc["symptom"].replace("_", " ")); kv("Sowing date", inc["sowing_date"])
    kv("Observed date", inc["observed_date"]); kv("Area affected (acres)", inc["area_acres"])
    mc(0, 5, t(inc.get("description") or ""))

    h("5. SEEDSURE-TEST observations")
    for o in inc["observations"]:
        pct = round(100 * o["seeds_germinated"] / o["seeds_sown"], 1) if o["seeds_sown"] else 0
        kv(f"Day {o['day_after_sowing']}", f"{o['seeds_germinated']} of {o['seeds_sown']} germinated ({pct}%)  {o.get('note') or ''}")
    if not inc["observations"]:
        pdf.cell(0, 6, "None recorded.", new_x="LMARGIN", new_y="NEXT")

    h("6. Related reports (pattern for review, not proof)")
    if cluster:
        mc(0, 5, t(f"{cluster['reports']} reports from {cluster['distinct_farms']} distinct farms. {cluster['explanation']}"))
    else:
        pdf.cell(0, 6, "No related reports grouped.", new_x="LMARGIN", new_y="NEXT")

    files = (p["files"] if p else []) + inc["files"]
    h("7. Evidence files (originals kept unchanged; SHA-256)")
    pdf.set_font("Courier", "", 7)
    for f in files:
        mc(0, 4, t(f"{f['kind']:<7} {f['filename']}  {f['sha256']}"))

    h("8. Timeline (append-only audit trail)")
    pdf.set_font("Helvetica", "", 9)
    for e in inc["timeline"]:
        note = (e.get("data") or {}).get("note", "")
        mc(0, 5, t(f"{e['ts'][:16].replace('T', ' ')}  {e['actor_role']}: {e['action'].replace('_', ' ')}"
                               + (f" -> {e['data'].get('to')}" if e["action"] == "status_changed" else "") + (f" - {note}" if note else "")))

    for f in files:
        if f["mime"].startswith("image/") and f["mime"] != "image/webp" and blobs.get(f["id"]):
            pdf.add_page(); pdf.set_font("Helvetica", "B", 11)
            pdf.cell(0, 8, t(f"Attachment: {f['kind']} - {f['filename']}"), new_x="LMARGIN", new_y="NEXT")
            try:
                pdf.image(io.BytesIO(blobs[f["id"]]), w=180)
            except Exception:  # unreadable image must not block the pack; the original stays in the vault
                pdf.set_font("Helvetica", "", 10)
                mc(0, 6, t(f"Image could not be rendered. Original kept in vault, SHA-256 {f['sha256']}"))
    return bytes(pdf.output())
