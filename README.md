# SEEDSURE — Team Aarohan MVP

Farmer PWA (React + TypeScript) + API (FastAPI + Pydantic), built from the SEEDSURE deck.
All demo data is fictional (batch FX-DEMO-01: 12 reports, 8 distinct farms, 8 of 12 evidence complete).

## Run
```
cd backend
python -m pip install --user fastapi "uvicorn[standard]" sqlalchemy python-multipart fpdf2 pytest httpx
python -m uvicorn main:app --port 8000
```
```
cd frontend
npm install
npm run dev        # http://localhost:5173 (proxies /api to :8000)
```
Sign in by picking a demo farmer or reviewer. Delete `backend/seedsure.db` and `backend/storage/` to reset demo data.

## Live
**https://seedsure.vercel.app**: Vercel (static frontend + FastAPI as a Python function at `/api`) with Neon PostgreSQL (`seedsure-db`, env `DATABASE_URL`).
Every push to `main` on GitHub deploys to production automatically (other branches get preview URLs). Manual deploy: `vercel deploy --prod`. Evidence files are stored in Postgres (uploads are capped at 4 MB; the app shrinks larger photos first).
The demo data seeds itself on first request. Anyone with the link can sign in as any demo user, so don't upload real personal data.

## Tests
- `cd backend && python -m pytest -q` — clustering rules, roles, idempotent sync, 409 conflicts, signed links, consent, PDF, append-only audit
- `cd frontend && node --test src/parsePacket.test.ts` — packet OCR parser (English + Marathi labels)

## Deck → implementation
| Deck | Where |
|---|---|
| Capture → Extract → Validate → Group → Review → Act | Purchase form (camera) → tesseract.js OCR (eng+mar+hin) → farmer confirms → `clustering.py` → reviewer dashboard → status + PDF pack |
| Every field tagged user · OCR · partner · official | `purchases.sources`; OCR tag only if confirmed unchanged |
| Originals kept, SHA-256, expiring signed links | `backend/storage/` (private), HMAC links, 5-min TTL |
| Rules-first clustering: batch, crop, symptom, 21-day window, distinct farms | `backend/clustering.py` (explainable text per group) |
| Append-only audit, corrections add events | `audit_events` + SQLite triggers blocking UPDATE/DELETE |
| Offline drafts; conflicts shown, never overwritten | IndexedDB drafts, `client_id` idempotency, `base_version` → 409 → conflict screen |
| Marathi · Hindi · English | `frontend/src/i18n.ts` |
| Leaflet + OSM, village-level only | Reviewer "Related reports" map |
| Human review, no auto-verdict, neutral wording | Banners, statuses (Under review / Information requested / Referred for inspection / Closed) |
| Consent and privacy | Per-report consent to share with reviewers and to count in anonymous district totals |

## MVP shortcuts (upgrade before pilot)
- SQLite locally; PostgreSQL (Neon) when `DATABASE_URL` is set, as on the live site. PostGIS not used yet.
- Demo sign-in (pick a user) instead of managed OTP auth.
- OCR runs in the browser with tesseract.js; language data downloads on first use. PaddleOCR / scikit-learn not used (rules first, as the deck says).
- No task queue: PDFs are generated per request.
- Marathi/Hindi strings need native-speaker review; a few reviewer-side labels fall back to English.
