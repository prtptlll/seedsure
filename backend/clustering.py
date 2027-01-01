"""Rules-first clustering: same batch + crop + symptom, observed within a 21-day window.

Output is explainable (every cluster says why it was grouped) and counts distinct farms,
because one farm reporting twice is not two independent signals. Not a verdict.
"""
from datetime import date
import hashlib
import re

WINDOW_DAYS = 21


def norm_batch(batch: str | None) -> str:
    # Batch IDs are stored as text exactly as entered; normalise only for matching.
    return re.sub(r"\s+", "", (batch or "")).upper()


def cluster_incidents(incidents: list[dict], window_days: int = WINDOW_DAYS) -> list[dict]:
    """incidents: dicts with id, farm_id, batch, crop, symptom, observed_date (date), evidence_complete, village, lat, lng."""
    groups: dict[tuple, list[dict]] = {}
    for inc in incidents:
        b = norm_batch(inc.get("batch"))
        if not b or not inc.get("observed_date"):
            continue
        key = (b, (inc["crop"] or "").lower(), (inc["symptom"] or "").lower())
        groups.setdefault(key, []).append(inc)

    clusters = []
    for (batch, crop, symptom), items in groups.items():
        items.sort(key=lambda i: i["observed_date"])
        # Single-linkage chain: a report joins if within window of the previous one.
        chains: list[list[dict]] = [[items[0]]]
        for inc in items[1:]:
            if (inc["observed_date"] - chains[-1][-1]["observed_date"]).days <= window_days:
                chains[-1].append(inc)
            else:
                chains.append([inc])
        for chain in chains:
            if len(chain) < 2:
                continue
            start: date = chain[0]["observed_date"]
            end: date = chain[-1]["observed_date"]
            farms = {i["farm_id"] for i in chain}
            cid = hashlib.sha1(f"{batch}|{crop}|{symptom}|{start}".encode()).hexdigest()[:10]
            clusters.append({
                "id": cid,
                "batch": chain[0]["batch"],
                "crop": crop,
                "symptom": symptom,
                "start": start.isoformat(),
                "end": end.isoformat(),
                "reports": len(chain),
                "distinct_farms": len(farms),
                "evidence_complete": sum(1 for i in chain if i.get("evidence_complete")),
                "incident_ids": [i["id"] for i in chain],
                "villages": sorted({i.get("village") or "" for i in chain} - {""}),
                "points": [{"id": i["id"], "village": i.get("village"), "lat": i.get("lat"), "lng": i.get("lng")} for i in chain],
                "explanation": (
                    f"Grouped because {len(chain)} reports share batch '{chain[0]['batch']}', crop '{crop}' "
                    f"and symptom '{symptom}', each observed within {window_days} days of the previous "
                    f"({start.isoformat()} to {end.isoformat()}). {len(farms)} distinct farms. "
                    "This is a pattern for human review, not proof of any fault."
                ),
            })
    clusters.sort(key=lambda c: (-c["distinct_farms"], -c["reports"]))
    return clusters
