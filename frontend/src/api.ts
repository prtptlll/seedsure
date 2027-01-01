import { get, set } from 'idb-keyval'

export type Src = 'user' | 'ocr' | 'partner' | 'official'
export type User = { id: number; name: string; role: 'farmer' | 'reviewer'; village?: string; taluka?: string; district?: string }
export type FileRec = { id: number; kind: 'packet' | 'bill' | 'field'; filename: string; sha256: string; mime: string; size: number }
export type Purchase = {
  id: number; crop: string; company: string; product: string; variety: string; batch_id: string; pack_date: string
  expiry_date: string; dealer: string; purchase_date: string; quantity: string; price: string
  sources: Record<string, Src>; version: number; files: FileRec[]; missing: string[]
}
export type AuditEv = { id: number; ts: string; actor_role: string; actor_id: number; entity: string; entity_id: number; action: string; data: any }
export type Incident = {
  id: number; purchase_id: number | null; crop: string; symptom: string; sowing_date: string | null; observed_date: string
  area_acres: number | null; description: string; village: string; taluka: string; district: string; lat: number; lng: number
  consent_review: boolean; consent_aggregate: boolean; status: string; batch_id: string | null; farmer_name: string
  evidence: Record<string, boolean>; evidence_complete: boolean
  purchase?: Purchase | null; files?: FileRec[]; timeline?: AuditEv[]
  observations?: { id: number; day_after_sowing: number; seeds_sown: number; seeds_germinated: number; note: string }[]
}
export type Cluster = {
  id: string; batch: string; crop: string; symptom: string; start: string; end: string; reports: number; distinct_farms: number
  evidence_complete: number; incident_ids: number[]; villages: string[]; explanation: string
  points: { id: number; village: string; lat: number; lng: number }[]
}

export class ApiError extends Error {
  status: number; detail: any
  constructor(status: number, detail: any) {
    super(typeof detail === 'string' ? detail : detail?.message || JSON.stringify(detail))
    this.status = status; this.detail = detail
  }
}

export const token = { get: () => localStorage.getItem('ss_token'), set: (t: string | null) => (t ? localStorage.setItem('ss_token', t) : localStorage.removeItem('ss_token')) }

export async function api<T = any>(path: string, opts: RequestInit & { json?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = { ...(opts.headers as any) }
  const t = token.get()
  if (t) headers.Authorization = `Bearer ${t}`
  if (opts.json !== undefined) { headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(opts.json) }
  const r = await fetch(path, { ...opts, headers })
  if (!r.ok) {
    let detail: any = r.statusText
    try { detail = (await r.json()).detail } catch { /* non-JSON error */ }
    throw new ApiError(r.status, detail)
  }
  return r.headers.get('content-type')?.includes('json') ? r.json() : (r as any)
}

const SHRINK_OVER = 3.5 * 1024 * 1024  // server cap is 4 MB (serverless body limit)

/** Only oversized photos are re-encoded; everything else is uploaded byte-for-byte as captured. */
async function shrinkIfHuge(file: Blob, name: string): Promise<[Blob, string]> {
  if (file.size <= SHRINK_OVER || !file.type.startsWith('image/')) return [file, name]
  const bmp = await createImageBitmap(file)
  const scale = Math.min(1, 2200 / Math.max(bmp.width, bmp.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(bmp.width * scale); canvas.height = Math.round(bmp.height * scale)
  canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height)
  const out = await new Promise<Blob>((res) => canvas.toBlob((b) => res(b!), 'image/jpeg', 0.85))
  return [out, name.replace(/\.\w+$/, '') + '.jpg']
}

export async function uploadFile(kind: string, original: Blob, originalName: string, ref: { purchase_id?: number; incident_id?: number }) {
  const [file, name] = await shrinkIfHuge(original, originalName)
  const fd = new FormData()
  fd.append('kind', kind)
  if (ref.purchase_id) fd.append('purchase_id', String(ref.purchase_id))
  if (ref.incident_id) fd.append('incident_id', String(ref.incident_id))
  fd.append('file', file, name)
  return api<FileRec>('/api/files', { method: 'POST', body: fd })
}

export async function openFile(id: number) {
  const w = window.open('', '_blank')  // open synchronously so popup blockers allow it
  const { url } = await api<{ url: string }>(`/api/files/${id}/link`)  // short-lived signed link
  if (w) w.location.href = url
}

export async function downloadPack(id: number) {
  const r: Response = await api(`/api/incidents/${id}/pack.pdf`)
  const a = document.createElement('a')
  a.href = URL.createObjectURL(await r.blob())
  a.download = `SEEDSURE-complaint-${id}.pdf`
  a.click()
}

// ---------- offline drafts (IndexedDB) ----------
export type DraftFile = { kind: 'packet' | 'bill' | 'field'; blob: Blob; name: string }
export type Draft =
  | { client_id: string; type: 'purchase'; body: any; files: DraftFile[]; saved: string }
  | { client_id: string; type: 'incident'; body: any; purchase_ref?: { id?: number; client_id?: string }; files: DraftFile[]; observation?: any; saved: string }
  | { client_id: string; type: 'purchase_edit'; purchase_id: number; body: any; saved: string }
export type Conflict = { draft: Draft & { type: 'purchase_edit' }; server: Purchase }

const DKEY = 'ss_drafts', CKEY = 'ss_conflicts', MKEY = 'ss_idmap'
export const drafts = {
  list: async () => ((await get(DKEY)) as Draft[]) || [],
  add: async (d: Draft) => set(DKEY, [...(await drafts.list()), d]),
  remove: async (cid: string) => set(DKEY, (await drafts.list()).filter((d) => d.client_id !== cid)),
  conflicts: async () => ((await get(CKEY)) as Conflict[]) || [],
  setConflicts: async (c: Conflict[]) => set(CKEY, c),
}
export const newId = () => crypto.randomUUID()

/** Push drafts in order. Idempotent via client_id; edit conflicts are parked for the farmer, never overwritten. */
export async function syncDrafts(): Promise<{ synced: number; failed: number; conflicts: number }> {
  const idmap: Record<string, number> = (await get(MKEY)) || {}
  let synced = 0, failed = 0, conflicts = 0
  for (const d of await drafts.list()) {
    try {
      if (d.type === 'purchase') {
        const p = await api<Purchase>('/api/purchases', { method: 'POST', json: { ...d.body, client_id: d.client_id } })
        for (const f of d.files) if (!p.files.some((x) => x.kind === f.kind && x.filename === f.name)) await uploadFile(f.kind, f.blob, f.name, { purchase_id: p.id })
        idmap[d.client_id] = p.id
      } else if (d.type === 'incident') {
        const pid = d.purchase_ref?.id ?? (d.purchase_ref?.client_id ? idmap[d.purchase_ref.client_id] : undefined)
        if (d.purchase_ref?.client_id && !pid) throw new Error('purchase not synced yet')
        const i = await api<Incident>('/api/incidents', { method: 'POST', json: { ...d.body, purchase_id: pid ?? null, client_id: d.client_id } })
        for (const f of d.files) if (!i.files?.some((x) => x.filename === f.name)) await uploadFile(f.kind, f.blob, f.name, { incident_id: i.id })
        if (d.observation && !i.observations?.length) await api(`/api/incidents/${i.id}/observations`, { method: 'POST', json: d.observation })
      } else {
        try {
          await api(`/api/purchases/${d.purchase_id}`, { method: 'PUT', json: d.body })
        } catch (e) {
          if (e instanceof ApiError && e.status === 409) {
            await drafts.setConflicts([...(await drafts.conflicts()), { draft: d, server: e.detail.server }])
            conflicts++
          } else throw e
        }
      }
      await drafts.remove(d.client_id)
      synced++
    } catch (e) {
      console.warn('sync failed for draft', d.client_id, e)
      failed++
    }
  }
  await set(MKEY, idmap)
  return { synced, failed, conflicts }
}
