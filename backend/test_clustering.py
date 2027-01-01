from datetime import date
from clustering import cluster_incidents


def inc(i, farm, d, batch="FX-DEMO-01", crop="cotton", symptom="poor_germination", ok=True):
    return dict(id=i, farm_id=farm, batch=batch, crop=crop, symptom=symptom,
                observed_date=date(2026, 6, d), evidence_complete=ok, village="V", lat=0, lng=0)


def test_groups_within_window_and_counts_distinct_farms():
    c = cluster_incidents([inc(1, "a", 1), inc(2, "a", 5), inc(3, "b", 20), inc(4, "c", 1, ok=False)])
    assert len(c) == 1
    assert c[0]["reports"] == 4 and c[0]["distinct_farms"] == 3 and c[0]["evidence_complete"] == 3


def test_splits_outside_window_and_ignores_other_batch_or_symptom():
    items = [inc(1, "a", 1), inc(2, "b", 2), inc(3, "c", 28), inc(4, "d", 29),
             inc(5, "e", 2, batch="other"), inc(6, "f", 2, symptom="wilting")]
    c = cluster_incidents(items)
    assert sorted(x["incident_ids"] for x in c) == [[1, 2], [3, 4]]


def test_batch_match_ignores_case_and_spaces_but_singletons_dropped():
    c = cluster_incidents([inc(1, "a", 1, batch="fx-demo-01"), inc(2, "b", 3, batch="FX-DEMO-01 "), inc(3, "c", 3, batch="ZZ")])
    assert len(c) == 1 and c[0]["reports"] == 2
