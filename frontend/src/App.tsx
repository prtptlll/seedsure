import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { CircleMarker, MapContainer, Popup, TileLayer } from 'react-leaflet'
import 'leaflet/dist/leaflet.css'
import {
  api, ApiError, downloadPack, drafts, newId, openFile, syncDrafts, token, uploadFile,
  type AuditEv, type Cluster, type Conflict, type Draft, type DraftFile, type Incident, type Purchase, type Src, type User,
} from './api'
import { makeT, type Lang } from './i18n'
import { parsePacket } from './parsePacket'

const PFIELDS = ['crop', 'company', 'product', 'variety', 'batch_id', 'pack_date', 'expiry_date', 'dealer', 'purchase_date', 'quantity', 'price'] as const
const SYMPTOMS = ['poor_germination', 'seedling_death', 'off_type_plants', 'poor_flowering', 'low_boll_or_pod_set', 'other']
const REVIEW_STATUSES = ['under_review', 'info_requested', 'referred_for_inspection', 'closed']
const today = () => new Date().toISOString().slice(0, 10)

type Ctx = { t: ReturnType<typeof makeT>; user: User; online: boolean; refreshDrafts: () => void; toast: (m: string) => void }
const AppCtx = createContext<Ctx>(null as any)
const useApp = () => useContext(AppCtx)

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))
const isNetworkError = (e: unknown) => !(e instanceof ApiError)

export default function App() {
  const [lang, setLang] = useState<Lang>((localStorage.getItem('ss_lang') as Lang) || 'en')
  const [user, setUser] = useState<User | null>(null)
  const [online, setOnline] = useState(navigator.onLine)
  const [draftCount, setDraftCount] = useState(0)
  const [msg, setMsg] = useState('')
  const t = useMemo(() => makeT(lang), [lang])

  const refreshDrafts = useCallback(() => { drafts.list().then((d) => setDraftCount(d.length)) }, [])
  const toast = useCallback((m: string) => { setMsg(m); setTimeout(() => setMsg(''), 4000) }, [])
  const doSync = useCallback(async () => {
    if (!navigator.onLine || !token.get()) return
    const r = await syncDrafts()
    refreshDrafts()
    if (r.synced || r.failed || r.conflicts) toast(`Synced ${r.synced}` + (r.failed ? `, ${r.failed} waiting` : '') + (r.conflicts ? `, ${r.conflicts} conflict(s) to resolve` : ''))
  }, [refreshDrafts, toast])

  useEffect(() => { localStorage.setItem('ss_lang', lang); document.documentElement.lang = lang }, [lang])
  useEffect(() => {
    if (token.get()) api<User>('/api/me').then(setUser).catch((e) => { if (!isNetworkError(e)) token.set(null) })
    refreshDrafts()
    const on = () => { setOnline(true); doSync() }, off = () => setOnline(false)
    window.addEventListener('online', on); window.addEventListener('offline', off)
    if ('serviceWorker' in navigator && import.meta.env.PROD) navigator.serviceWorker.register('/sw.js')
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off) }
  }, [doSync, refreshDrafts])
  useEffect(() => { if (user) doSync() }, [user, doSync])

  return (
    <div className="app">
      <header className="top">
        <div className="brand"><img src="/favicon.svg" alt="" /><div><b>SEEDSURE</b><small>{t('tagline')}</small></div></div>
        <div className="top-right">
          <select aria-label="Language" value={lang} onChange={(e) => setLang(e.target.value as Lang)}>
            <option value="mr">मराठी</option><option value="hi">हिंदी</option><option value="en">English</option>
          </select>
          <span className={`pill ${online ? 'ok' : 'warn'}`}>{online ? t('online') : t('offline')}</span>
          {user && draftCount > 0 && <button className="small" onClick={doSync} disabled={!online}>{t('sync')} ({draftCount})</button>}
          {user && <span className="muted who">{user.name}</span>}
          {user && <button className="small ghost" onClick={() => { token.set(null); setUser(null) }}>{t('signout')}</button>}
        </div>
      </header>
      {user ? (
        <AppCtx.Provider value={{ t, user, online, refreshDrafts, toast }}>
          <p className="neutral">{t('neutral')}</p>
          {user.role === 'farmer' ? <FarmerApp /> : <ReviewerApp />}
        </AppCtx.Provider>
      ) : <Login t={t} onLogin={setUser} />}
      {msg && <div className="toast" role="status">{msg}</div>}
    </div>
  )
}

function Login({ t, onLogin }: { t: ReturnType<typeof makeT>; onLogin: (u: User) => void }) {
  const [users, setUsers] = useState<User[]>([])
  const [err, setErr] = useState('')
  useEffect(() => { api<User[]>('/api/auth/demo-users').then(setUsers).catch((e) => setErr(errMsg(e))) }, [])
  const go = async (id: number) => {
    const r = await api<{ token: string; user: User }>('/api/auth/login', { method: 'POST', json: { user_id: id } })
    token.set(r.token); onLogin(r.user)
  }
  return (
    <main className="card login">
      <h1>{t('signin')}</h1>
      <p className="muted">Demo sign-in with fictional users. A managed sign-in (OTP) replaces this before any pilot.</p>
      {err && <p className="error">{err}</p>}
      {(['farmer', 'reviewer'] as const).map((role) => (
        <section key={role}>
          <h3>{t(role)}</h3>
          <div className="user-grid">
            {users.filter((u) => u.role === role).map((u) => <button key={u.id} className="ghost" onClick={() => go(u.id)}>{u.name}</button>)}
          </div>
        </section>
      ))}
    </main>
  )
}

function Tabs<T extends string>({ tabs, value, onChange }: { tabs: [T, string][]; value: T; onChange: (v: T) => void }) {
  return <nav className="tabs">{tabs.map(([k, label]) => <button key={k} className={value === k ? 'active' : ''} onClick={() => onChange(k)}>{label}</button>)}</nav>
}

const SrcTag = ({ s }: { s?: Src }) => (s ? <span className={`src src-${s}`} title="Where this value came from">{s}</span> : null)
const StatusBadge = ({ s }: { s: string }) => { const { t } = useApp(); return <span className={`status st-${s}`}>{t(`s_${s}`)}</span> }

// ================= FARMER =================
type FView = 'vault' | 'purchase' | 'report' | 'reports' | 'drafts'

function FarmerApp() {
  const { t } = useApp()
  const [view, setView] = useState<FView>('vault')
  const [openId, setOpenId] = useState<number | null>(null)
  if (openId) return <IncidentDetail id={openId} onBack={() => setOpenId(null)} />
  return (
    <>
      <Tabs<FView> value={view} onChange={setView} tabs={[['vault', t('vault')], ['purchase', t('newPurchase')], ['report', t('report')], ['reports', t('myReports')], ['drafts', t('drafts')]]} />
      {view === 'vault' && <Vault />}
      {view === 'purchase' && <PurchaseForm onDone={() => setView('vault')} />}
      {view === 'report' && <ReportForm onDone={() => setView('reports')} />}
      {view === 'reports' && <MyReports onOpen={setOpenId} />}
      {view === 'drafts' && <DraftsView />}
    </>
  )
}

function Vault() {
  const { t, toast } = useApp()
  const [items, setItems] = useState<Purchase[] | null>(null)
  const [err, setErr] = useState('')
  const load = useCallback(() => api<Purchase[]>('/api/purchases').then(setItems).catch((e) => setErr(errMsg(e))), [])
  useEffect(() => { load() }, [load])
  if (err) return <p className="error">{err}</p>
  if (!items) return <p className="muted">…</p>
  if (!items.length) return <p className="card muted">No purchases saved yet. Use "{t('newPurchase')}".</p>
  return <div className="list">{items.map((p) => <PurchaseCard key={p.id} p={p} onChange={() => { load(); toast('Saved') }} />)}</div>
}

function PurchaseCard({ p, onChange }: { p: Purchase; onChange: () => void }) {
  const { t, online, refreshDrafts, toast } = useApp()
  const [edit, setEdit] = useState(false)
  const [form, setForm] = useState<Record<string, string>>({})
  const startEdit = () => { setForm(Object.fromEntries(PFIELDS.map((f) => [f, p[f] || '']))); setEdit(true) }
  const saveEdit = async () => {
    const body = { ...form, base_version: p.version, sources: Object.fromEntries(PFIELDS.filter((f) => form[f] !== (p[f] || '')).map((f) => [f, 'user'])) }
    try {
      if (!online) throw new TypeError('offline')
      await api(`/api/purchases/${p.id}`, { method: 'PUT', json: body })
      setEdit(false); onChange()
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) { toast(t('conflict') + ': ' + e.message); onChange(); return }
      if (e instanceof ApiError) { toast(e.message); return }
      await drafts.add({ client_id: newId(), type: 'purchase_edit', purchase_id: p.id, body, saved: new Date().toISOString() })
      refreshDrafts(); setEdit(false); toast('Saved as offline draft')
    }
  }
  const upload = async (kind: 'packet' | 'bill', f?: File) => {
    if (!f) return
    try { await uploadFile(kind, f, f.name, { purchase_id: p.id }); onChange() } catch (e) { toast(errMsg(e)) }
  }
  return (
    <article className="card">
      <div className="row between">
        <h3>{p.product || p.crop || 'Seed purchase'} <span className="muted">· {p.batch_id || '—'}</span></h3>
        {p.missing.length ? <span className="pill warn">{t('missing')}: {p.missing.length}</span> : <span className="pill ok">{t('complete')}</span>}
      </div>
      {edit ? (
        <div className="grid2">
          {PFIELDS.map((f) => <label key={f}>{t(f)}<input value={form[f]} type={f.endsWith('date') ? 'date' : 'text'} onChange={(e) => setForm({ ...form, [f]: e.target.value })} /></label>)}
          <div className="row"><button onClick={saveEdit}>{t('save')}</button><button className="ghost" onClick={() => setEdit(false)}>{t('cancel')}</button></div>
        </div>
      ) : (
        <dl className="fields">
          {PFIELDS.map((f) => <div key={f}><dt>{t(f)}</dt><dd>{p[f] || <span className="muted">—</span>} <SrcTag s={p.sources?.[f]} /></dd></div>)}
        </dl>
      )}
      {p.missing.length > 0 && (
        <div className="missing">
          <b>{t('missing')}:</b> {p.missing.map((m) => <span key={m} className="chip">{t(`m_${m}`)}</span>)}
          <div className="muted">{t('addNow')}</div>
          <div className="row">
            {p.missing.includes('packet') && <label className="file-btn">{t('packetPhoto')}<input type="file" accept="image/*" capture="environment" onChange={(e) => upload('packet', e.target.files?.[0])} /></label>}
            {p.missing.includes('bill') && <label className="file-btn">{t('billPhoto')}<input type="file" accept="image/*,application/pdf" capture="environment" onChange={(e) => upload('bill', e.target.files?.[0])} /></label>}
          </div>
        </div>
      )}
      <FileList files={p.files} />
      {!edit && <button className="small ghost" onClick={startEdit}>✎ Correct details</button>}
    </article>
  )
}

function FileList({ files }: { files?: { id: number; kind: string; filename: string; sha256: string }[] }) {
  if (!files?.length) return null
  return (
    <ul className="files">
      {files.map((f) => <li key={f.id}><button className="link" onClick={() => openFile(f.id)}>{f.kind}: {f.filename}</button> <code title="SHA-256 of the original file">{f.sha256.slice(0, 12)}…</code></li>)}
    </ul>
  )
}

async function runOcr(img: Blob): Promise<string> {
  const { createWorker } = await import('tesseract.js')
  const w = await createWorker(['eng', 'mar', 'hin'])
  try { return (await w.recognize(img)).data.text } finally { await w.terminate() }
}

function PurchaseForm({ onDone }: { onDone: () => void }) {
  const { t, online, refreshDrafts, toast } = useApp()
  const [packet, setPacket] = useState<DraftFile | null>(null)
  const [bill, setBill] = useState<DraftFile | null>(null)
  const [form, setForm] = useState<Record<string, string>>({ purchase_date: today() })
  const [ocrVals, setOcrVals] = useState<Record<string, string>>({})
  const [ocrRaw, setOcrRaw] = useState('')
  const [busy, setBusy] = useState(false)
  const preview = useMemo(() => (packet ? URL.createObjectURL(packet.blob) : ''), [packet])

  const read = async (blob: Blob) => {
    setBusy(true)
    try {
      const text = await runOcr(blob)
      const parsed = parsePacket(text)
      setOcrRaw(text); setOcrVals(parsed as Record<string, string>)
      setForm((f) => ({ ...f, ...parsed }))
    } catch (e) { toast('Could not read the packet (OCR needs network the first time). Enter details by hand. ' + errMsg(e)) }
    finally { setBusy(false) }
  }
  const useDemo = async () => {
    const blob = await (await fetch('/demo-packet.png')).blob()
    setPacket({ kind: 'packet', blob, name: 'demo-packet.png' })
    read(blob)
  }
  // A value is tagged 'ocr' only if the farmer confirmed it unchanged; any edit makes it 'user'.
  const sources = () => Object.fromEntries(PFIELDS.filter((f) => form[f]).map((f) => [f, ocrVals[f] && ocrVals[f] === form[f] ? 'ocr' : 'user']))
  const body = () => ({ ...Object.fromEntries(PFIELDS.map((f) => [f, form[f] || ''])), sources: sources(), ocr_raw: ocrRaw })
  const files = () => [packet, bill].filter(Boolean) as DraftFile[]

  const saveDraft = async (why = 'Saved as offline draft') => {
    await drafts.add({ client_id: newId(), type: 'purchase', body: body(), files: files(), saved: new Date().toISOString() })
    refreshDrafts(); toast(why); onDone()
  }
  const save = async () => {
    if (!online) return saveDraft()
    setBusy(true)
    const client_id = newId()
    try {
      const p = await api<Purchase>('/api/purchases', { method: 'POST', json: { ...body(), client_id } })
      for (const f of files()) await uploadFile(f.kind, f.blob, f.name, { purchase_id: p.id })
      const missing = [...(packet ? [] : ['packet']), ...(bill ? [] : ['bill']), ...p.missing.filter((m) => m !== 'packet' && m !== 'bill')]
      toast(missing.length ? `${t('missing')}: ${missing.map((m) => t(`m_${m}`)).join(', ')}` : t('complete'))
      onDone()
    } catch (e) {
      if (isNetworkError(e)) await saveDraft('Network failed — saved as draft'); else toast(errMsg(e))
    } finally { setBusy(false) }
  }
  const pickFile = (kind: 'packet' | 'bill', f?: File) => f && (kind === 'packet' ? setPacket : setBill)({ kind, blob: f, name: f.name })

  return (
    <main className="card">
      <h2>{t('newPurchase')}</h2>
      <section className="capture">
        <div>
          <h4>1. {t('scanPacket')}</h4>
          <div className="row">
            <label className="file-btn">📷 {t('packetPhoto')}<input type="file" accept="image/*" capture="environment" onChange={(e) => pickFile('packet', e.target.files?.[0])} /></label>
            <button className="ghost small" onClick={useDemo} disabled={busy}>{t('tryDemo')}</button>
          </div>
          {preview && <img className="preview" src={preview} alt="packet" />}
          {packet && <button className="small" onClick={() => read(packet.blob)} disabled={busy}>{busy ? t('reading') : t('readPacket')}</button>}
        </div>
        <div>
          <h4>2. {t('billPhoto')}</h4>
          <label className="file-btn">🧾 {t('billPhoto')}<input type="file" accept="image/*,application/pdf" capture="environment" onChange={(e) => pickFile('bill', e.target.files?.[0])} /></label>
          {bill && <p className="muted">✓ {bill.name}</p>}
        </div>
      </section>
      <h4>3. {t('confirmOcr')}</h4>
      <div className="grid2">
        {PFIELDS.map((f) => (
          <label key={f} className={ocrVals[f] ? 'from-ocr' : ''}>
            <span>{t(f)} {ocrVals[f] && <SrcTag s={ocrVals[f] === form[f] ? 'ocr' : 'user'} />}</span>
            <input value={form[f] || ''} type={f.endsWith('date') ? 'date' : 'text'} onChange={(e) => setForm({ ...form, [f]: e.target.value })} />
          </label>
        ))}
      </div>
      {(!packet || !bill || !form.batch_id || !form.dealer) && (
        <p className="missing"><b>{t('missing')}:</b> {!packet && <span className="chip">{t('m_packet')}</span>}{!bill && <span className="chip">{t('m_bill')}</span>}{!form.batch_id && <span className="chip">{t('m_batch_id')}</span>}{!form.dealer && <span className="chip">{t('m_dealer')}</span>} <span className="muted">— you can still save and add these later.</span></p>
      )}
      <div className="row"><button onClick={save} disabled={busy}>{t('save')}</button><button className="ghost" onClick={() => saveDraft()} disabled={busy}>{t('saveDraft')}</button></div>
    </main>
  )
}

function ReportForm({ onDone }: { onDone: () => void }) {
  const { t, online, refreshDrafts, toast } = useApp()
  const [purchases, setPurchases] = useState<Purchase[]>([])
  const [draftPurchases, setDraftPurchases] = useState<Draft[]>([])
  const [ref, setRef] = useState('')
  const [f, setF] = useState({ crop: '', symptom: 'poor_germination', sowing_date: '', observed_date: today(), area_acres: '', description: '' })
  const [obs, setObs] = useState({ day_after_sowing: '', seeds_sown: '', seeds_germinated: '', note: '' })
  const [photo, setPhoto] = useState<DraftFile | null>(null)
  const [consent, setConsent] = useState({ consent_review: true, consent_aggregate: false })
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    api<Purchase[]>('/api/purchases').then(setPurchases).catch(() => {})
    drafts.list().then((d) => setDraftPurchases(d.filter((x) => x.type === 'purchase')))
  }, [])
  const choose = (v: string) => {
    setRef(v)
    const p = purchases.find((x) => `s:${x.id}` === v)
    const dp = draftPurchases.find((x) => `d:${x.client_id}` === v) as any
    const crop = p?.crop || dp?.body?.crop
    if (crop) setF((s) => ({ ...s, crop }))
  }
  const hasObs = obs.seeds_sown !== ''
  const observation = hasObs ? { day_after_sowing: +obs.day_after_sowing || 0, seeds_sown: +obs.seeds_sown, seeds_germinated: +obs.seeds_germinated || 0, note: obs.note } : undefined
  const body = { ...f, area_acres: f.area_acres ? +f.area_acres : null, sowing_date: f.sowing_date || null, ...consent }
  const purchase_ref = ref.startsWith('s:') ? { id: +ref.slice(2) } : ref.startsWith('d:') ? { client_id: ref.slice(2) } : undefined

  const saveDraft = async (why = 'Saved as offline draft') => {
    await drafts.add({ client_id: newId(), type: 'incident', body, purchase_ref, files: photo ? [photo] : [], observation, saved: new Date().toISOString() })
    refreshDrafts(); toast(why); onDone()
  }
  const submit = async () => {
    if (!f.crop) return toast(t('crop') + '?')
    if (observation && observation.seeds_germinated > observation.seeds_sown) return toast('Seeds came up cannot be more than seeds sown')
    if (!online || purchase_ref?.client_id) return saveDraft(purchase_ref?.client_id ? 'Saved as draft (linked purchase is still a draft)' : undefined)
    setBusy(true)
    try {
      const i = await api<Incident>('/api/incidents', { method: 'POST', json: { ...body, purchase_id: purchase_ref?.id ?? null, client_id: newId() } })
      if (photo) await uploadFile('field', photo.blob, photo.name, { incident_id: i.id })
      if (observation) await api(`/api/incidents/${i.id}/observations`, { method: 'POST', json: observation })
      toast(t('s_submitted')); onDone()
    } catch (e) {
      if (isNetworkError(e)) await saveDraft('Network failed — saved as draft'); else toast(errMsg(e))
    } finally { setBusy(false) }
  }
  return (
    <main className="card">
      <h2>{t('report')}</h2>
      <div className="grid2">
        <label>{t('linkPurchase')}
          <select value={ref} onChange={(e) => choose(e.target.value)}>
            <option value="">{t('none')}</option>
            {purchases.map((p) => <option key={p.id} value={`s:${p.id}`}>{p.product || p.crop} · {p.batch_id || '—'} · {p.purchase_date}</option>)}
            {draftPurchases.map((d: any) => <option key={d.client_id} value={`d:${d.client_id}`}>[draft] {d.body.product || d.body.crop} · {d.body.batch_id}</option>)}
          </select>
        </label>
        <label>{t('crop')}<input value={f.crop} onChange={(e) => setF({ ...f, crop: e.target.value })} required /></label>
        <label>{t('symptom')}<select value={f.symptom} onChange={(e) => setF({ ...f, symptom: e.target.value })}>{SYMPTOMS.map((s) => <option key={s} value={s}>{t(`y_${s}`)}</option>)}</select></label>
        <label>{t('area')}<input type="number" min="0" step="0.1" value={f.area_acres} onChange={(e) => setF({ ...f, area_acres: e.target.value })} /></label>
        <label>{t('sowing_date')}<input type="date" value={f.sowing_date} onChange={(e) => setF({ ...f, sowing_date: e.target.value })} /></label>
        <label>{t('observed_date')}<input type="date" value={f.observed_date} onChange={(e) => setF({ ...f, observed_date: e.target.value })} /></label>
      </div>
      <label>{t('description')}<textarea rows={3} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
      <label className="file-btn">📷 {t('fieldPhoto')}<input type="file" accept="image/*" capture="environment" onChange={(e) => { const x = e.target.files?.[0]; if (x) setPhoto({ kind: 'field', blob: x, name: x.name }) }} /></label>
      {photo && <span className="muted"> ✓ {photo.name}</span>}
      <fieldset>
        <legend>{t('test')}</legend>
        <p className="muted">{t('testHelp')}</p>
        <div className="grid4">
          <label>{t('day')}<input type="number" min="0" value={obs.day_after_sowing} onChange={(e) => setObs({ ...obs, day_after_sowing: e.target.value })} /></label>
          <label>{t('sown')}<input type="number" min="1" value={obs.seeds_sown} onChange={(e) => setObs({ ...obs, seeds_sown: e.target.value })} /></label>
          <label>{t('germinated')}<input type="number" min="0" value={obs.seeds_germinated} onChange={(e) => setObs({ ...obs, seeds_germinated: e.target.value })} /></label>
          <label>{t('note')}<input value={obs.note} onChange={(e) => setObs({ ...obs, note: e.target.value })} /></label>
        </div>
        {hasObs && +obs.seeds_sown > 0 && <p><b>{Math.round((100 * (+obs.seeds_germinated || 0)) / +obs.seeds_sown)}%</b> germination</p>}
      </fieldset>
      <fieldset>
        <legend>{t('consent')}</legend>
        <label className="check"><input type="checkbox" checked={consent.consent_review} onChange={(e) => setConsent({ ...consent, consent_review: e.target.checked })} />{t('consentReview')}</label>
        <label className="check"><input type="checkbox" checked={consent.consent_aggregate} onChange={(e) => setConsent({ ...consent, consent_aggregate: e.target.checked })} />{t('consentAgg')}</label>
      </fieldset>
      <div className="row"><button onClick={submit} disabled={busy}>{t('submit')}</button><button className="ghost" onClick={() => saveDraft()} disabled={busy}>{t('saveDraft')}</button></div>
    </main>
  )
}

function MyReports({ onOpen }: { onOpen: (id: number) => void }) {
  const { t } = useApp()
  const [items, setItems] = useState<Incident[] | null>(null)
  useEffect(() => { api<Incident[]>('/api/incidents').then(setItems).catch(() => setItems([])) }, [])
  if (!items) return <p className="muted">…</p>
  if (!items.length) return <p className="card muted">No reports yet.</p>
  return <IncidentTable items={items} onOpen={onOpen} t={t} />
}

function IncidentTable({ items, onOpen, t, showFarmer }: { items: Incident[]; onOpen: (id: number) => void; t: Ctx['t']; showFarmer?: boolean }) {
  return (
    <div className="table-wrap">
      <table className="table">
        <thead><tr><th>#</th>{showFarmer && <th>Farmer / village</th>}<th>{t('crop')}</th><th>{t('symptom')}</th><th>{t('batch_id')}</th><th>{t('observed_date')}</th><th>Evidence</th><th>{t('status')}</th></tr></thead>
        <tbody>
          {items.map((i) => {
            const have = Object.values(i.evidence).filter(Boolean).length, all = Object.keys(i.evidence).length
            return (
              <tr key={i.id} onClick={() => onOpen(i.id)} className="clickable">
                <td>{i.id}</td>{showFarmer && <td>{i.farmer_name}</td>}<td>{i.crop}</td><td>{t(`y_${i.symptom}`)}</td><td>{i.batch_id || '—'}</td><td>{i.observed_date}</td>
                <td><span className={`pill ${i.evidence_complete ? 'ok' : 'warn'}`}>{have}/{all}</span></td><td><StatusBadge s={i.status} /></td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function IncidentDetail({ id, onBack }: { id: number; onBack: () => void }) {
  const { t, user, toast } = useApp()
  const [i, setI] = useState<Incident | null>(null)
  const [note, setNote] = useState('')
  const [status, setStatus] = useState('under_review')
  const [obs, setObs] = useState({ day_after_sowing: '', seeds_sown: '', seeds_germinated: '' })
  const load = useCallback(() => api<Incident>(`/api/incidents/${id}`).then(setI).catch((e) => toast(errMsg(e))), [id, toast])
  useEffect(() => { load() }, [load])
  if (!i) return <p className="muted">…</p>
  const mine = user.role === 'farmer'
  const act = async (fn: () => Promise<Incident>) => { try { setI(await fn()); setNote('') } catch (e) { toast(errMsg(e)) } }
  const lastInfoReq = [...(i.timeline || [])].reverse().find((e) => e.action === 'status_changed' && e.data?.to === 'info_requested')

  return (
    <main>
      <button className="ghost small" onClick={onBack}>← Back</button>
      <article className="card">
        <div className="row between">
          <h2>#{i.id} · {i.crop} · {t(`y_${i.symptom}`)}</h2>
          <StatusBadge s={i.status} />
        </div>
        <p className="muted">{i.farmer_name} · {i.village}, {i.taluka}, {i.district} · {t('observed_date')}: {i.observed_date} {i.sowing_date && `· ${t('sowing_date')}: ${i.sowing_date}`} {i.area_acres != null && `· ${i.area_acres} ac`}</p>
        {i.description && <p>{i.description}</p>}
        {mine && i.status === 'info_requested' && lastInfoReq && <div className="callout"><b>{t('s_info_requested')}:</b> {lastInfoReq.data.note}</div>}
        <div className="row"><button onClick={() => downloadPack(i.id).catch((e) => toast(errMsg(e)))}>⬇ {t('pack')}</button></div>
      </article>

      <div className="cols">
        <article className="card">
          <h3>Evidence checklist</h3>
          <ul className="checklist">{Object.entries(i.evidence).map(([k, ok]) => <li key={k} className={ok ? 'ok' : 'no'}>{ok ? '✓' : '✗'} {t(`e_${k}`)}</li>)}</ul>
          {i.purchase && (
            <>
              <h4>Seed purchase</h4>
              <dl className="fields">{PFIELDS.map((f) => <div key={f}><dt>{t(f)}</dt><dd>{i.purchase![f] || '—'} <SrcTag s={i.purchase!.sources?.[f]} /></dd></div>)}</dl>
              <FileList files={i.purchase.files} />
            </>
          )}
          <FileList files={i.files} />
          {mine && <label className="file-btn">📷 {t('fieldPhoto')}<input type="file" accept="image/*" capture="environment" onChange={async (e) => { const x = e.target.files?.[0]; if (x) { await uploadFile('field', x, x.name, { incident_id: i.id }).catch((er) => toast(errMsg(er))); load() } }} /></label>}
        </article>

        <article className="card">
          <h3>{t('test')}</h3>
          {i.observations?.length ? (
            <table className="table"><thead><tr><th>{t('day')}</th><th>{t('sown')}</th><th>{t('germinated')}</th><th>%</th><th>{t('note')}</th></tr></thead>
              <tbody>{i.observations.map((o) => <tr key={o.id}><td>{o.day_after_sowing}</td><td>{o.seeds_sown}</td><td>{o.seeds_germinated}</td><td>{Math.round((100 * o.seeds_germinated) / o.seeds_sown)}%</td><td>{o.note}</td></tr>)}</tbody></table>
          ) : <p className="muted">—</p>}
          {mine && (
            <div className="grid4">
              <label>{t('day')}<input type="number" value={obs.day_after_sowing} onChange={(e) => setObs({ ...obs, day_after_sowing: e.target.value })} /></label>
              <label>{t('sown')}<input type="number" value={obs.seeds_sown} onChange={(e) => setObs({ ...obs, seeds_sown: e.target.value })} /></label>
              <label>{t('germinated')}<input type="number" value={obs.seeds_germinated} onChange={(e) => setObs({ ...obs, seeds_germinated: e.target.value })} /></label>
              <button className="small" onClick={() => act(() => api(`/api/incidents/${i.id}/observations`, { method: 'POST', json: { day_after_sowing: +obs.day_after_sowing, seeds_sown: +obs.seeds_sown, seeds_germinated: +obs.seeds_germinated } }))}>{t('addObs')}</button>
            </div>
          )}
          {mine && (
            <>
              <h3>{t('consent')}</h3>
              <label className="check"><input type="checkbox" checked={i.consent_review} onChange={(e) => act(() => api(`/api/incidents/${i.id}/consent`, { method: 'PUT', json: { consent_review: e.target.checked, consent_aggregate: i.consent_aggregate } }))} />{t('consentReview')}</label>
              <label className="check"><input type="checkbox" checked={i.consent_aggregate} onChange={(e) => act(() => api(`/api/incidents/${i.id}/consent`, { method: 'PUT', json: { consent_review: i.consent_review, consent_aggregate: e.target.checked } }))} />{t('consentAgg')}</label>
            </>
          )}
        </article>
      </div>

      <article className="card">
        <h3>{mine ? t('respond') : t('setStatus')}</h3>
        {!mine && <select value={status} onChange={(e) => setStatus(e.target.value)}>{REVIEW_STATUSES.map((s) => <option key={s} value={s}>{t(`s_${s}`)}</option>)}</select>}
        <textarea rows={2} placeholder={mine ? '' : 'Note (required when requesting information). Use neutral wording.'} value={note} onChange={(e) => setNote(e.target.value)} />
        <button onClick={() => act(() => mine
          ? api(`/api/incidents/${i.id}/respond`, { method: 'POST', json: { note } })
          : api(`/api/review/incidents/${i.id}/status`, { method: 'POST', json: { status, note } }))} disabled={mine && !note.trim()}>{mine ? t('send') : t('update')}</button>
      </article>

      <article className="card">
        <h3>{t('timeline')}</h3>
        <Timeline events={i.timeline || []} />
      </article>
    </main>
  )
}

function Timeline({ events }: { events: AuditEv[] }) {
  const { t } = useApp()
  return (
    <ol className="timeline">
      {events.map((e) => (
        <li key={e.id}>
          <time>{new Date(e.ts).toLocaleString()}</time> <b>{e.actor_role}</b> · {e.action.replace(/_/g, ' ')}
          {e.action === 'status_changed' && <> → <StatusBadge s={e.data.to} /></>}
          {e.data?.note && <div className="muted">“{e.data.note}”</div>}
          {e.action === 'observation_added' && <span className="muted"> ({e.data.seeds_germinated}/{e.data.seeds_sown})</span>}
          {e.action === 'consent_changed' && <span className="muted"> (review: {String(e.data.consent_review)}, aggregate: {String(e.data.consent_aggregate)})</span>}
        </li>
      ))}
      {!events.length && <li className="muted">{t('none')}</li>}
    </ol>
  )
}

function DraftsView() {
  const { t, refreshDrafts, toast } = useApp()
  const [list, setList] = useState<Draft[]>([])
  const [conflicts, setConflicts] = useState<Conflict[]>([])
  const load = useCallback(async () => { setList(await drafts.list()); setConflicts(await drafts.conflicts()); refreshDrafts() }, [refreshDrafts])
  useEffect(() => { load() }, [load])
  const resolve = async (c: Conflict, useMine: boolean) => {
    if (useMine) {
      try { await api(`/api/purchases/${c.draft.purchase_id}`, { method: 'PUT', json: { ...c.draft.body, base_version: c.server.version } }) }
      catch (e) { return toast(errMsg(e)) }
    }
    await drafts.setConflicts(conflicts.filter((x) => x !== c)); load(); toast('Resolved')
  }
  return (
    <main className="card">
      <h2>{t('drafts')}</h2>
      {conflicts.map((c, n) => (
        <div key={n} className="callout">
          <b>{t('conflict')}</b> — purchase #{c.draft.purchase_id} changed since your offline edit. Nothing was overwritten.
          <table className="table"><thead><tr><th>Field</th><th>Saved version</th><th>Your draft</th></tr></thead>
            <tbody>{PFIELDS.filter((f) => (c.draft.body[f] || '') !== (c.server[f] || '')).map((f) => <tr key={f}><td>{t(f)}</td><td>{c.server[f]}</td><td><b>{c.draft.body[f]}</b></td></tr>)}</tbody></table>
          <div className="row"><button className="ghost small" onClick={() => resolve(c, false)}>{t('keepServer')}</button><button className="small" onClick={() => resolve(c, true)}>{t('useMine')}</button></div>
        </div>
      ))}
      {!list.length && !conflicts.length && <p className="muted">No drafts waiting. Drafts saved without network appear here and sync automatically when online.</p>}
      <ul className="files">{list.map((d) => <li key={d.client_id}>{d.type} · {new Date(d.saved).toLocaleString()} · {(d as any).body?.crop || ''} {(d as any).body?.batch_id || ''} <button className="link" onClick={async () => { await drafts.remove(d.client_id); load() }}>discard</button></li>)}</ul>
    </main>
  )
}

// ================= REVIEWER =================
type RView = 'clusters' | 'queue' | 'aggregate' | 'audit'

function ReviewerApp() {
  const { t } = useApp()
  const [view, setView] = useState<RView>('clusters')
  const [openId, setOpenId] = useState<number | null>(null)
  const [incidents, setIncidents] = useState<Incident[]>([])
  const [clusters, setClusters] = useState<Cluster[]>([])
  useEffect(() => {
    if (openId) return
    api<Incident[]>('/api/incidents').then(setIncidents)
    api<Cluster[]>('/api/review/clusters').then(setClusters)
  }, [openId])
  if (openId) return <IncidentDetail id={openId} onBack={() => setOpenId(null)} />
  return (
    <>
      <Tabs<RView> value={view} onChange={setView} tabs={[['clusters', t('clusters')], ['queue', t('queue')], ['aggregate', t('aggregate')], ['audit', t('audit')]]} />
      <p className="callout">Pattern detection is not proof of fraud. Official findings come only from authorised processes.</p>
      {view === 'clusters' && <ClustersView clusters={clusters} incidents={incidents} onOpen={setOpenId} />}
      {view === 'queue' && <QueueView incidents={incidents} onOpen={setOpenId} />}
      {view === 'aggregate' && <AggregateView />}
      {view === 'audit' && <AuditView />}
    </>
  )
}

function ClustersView({ clusters, incidents, onOpen }: { clusters: Cluster[]; incidents: Incident[]; onOpen: (id: number) => void }) {
  const { t } = useApp()
  const [sel, setSel] = useState<string | null>(null)
  const chosen = clusters.find((c) => c.id === sel) || clusters[0]
  const inCluster = new Set(chosen?.incident_ids || [])
  const points = Object.values(incidents.reduce<Record<string, { v: string; lat: number; lng: number; n: number; hit: number }>>((acc, i) => {
    if (i.lat == null) return acc
    const a = (acc[i.village] ||= { v: i.village, lat: i.lat, lng: i.lng, n: 0, hit: 0 })
    a.n++; if (inCluster.has(i.id)) a.hit++
    return acc
  }, {}))
  return (
    <>
      <div className="cols">
        <div>
          {!clusters.length && <p className="card muted">No related reports grouped yet.</p>}
          {clusters.map((c) => (
            <article key={c.id} className={`card cluster ${chosen?.id === c.id ? 'selected' : ''}`} onClick={() => setSel(c.id)}>
              <div className="row between"><h3>Batch {c.batch}</h3><span className="muted">{c.crop} · {t(`y_${c.symptom}`)}</span></div>
              <div className="stats">
                <div><b>{c.reports}</b><span>{t('reports')}</span></div>
                <div><b>{c.distinct_farms}</b><span>{t('farms')}</span></div>
                <div><b>{c.evidence_complete} / {c.reports}</b><span>{t('evComplete')}</span></div>
              </div>
              <p className="muted">{c.start} → {c.end} · {c.villages.join(', ')}</p>
              <details><summary>{t('why')}</summary><p>{c.explanation}</p></details>
            </article>
          ))}
        </div>
        <article className="card">
          <h3>{t('map')}</h3>
          <MapContainer center={[19.95, 75.3]} zoom={8} className="map" scrollWheelZoom={false}>
            <TileLayer attribution='&copy; OpenStreetMap contributors' url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" />
            {points.map((p) => (
              <CircleMarker key={p.v} center={[p.lat, p.lng]} radius={6 + p.n * 2} pathOptions={{ color: p.hit ? '#b5532b' : '#1f5f3a', fillOpacity: 0.55 }}>
                <Popup>{p.v}: {p.n} report(s){p.hit ? `, ${p.hit} in selected group` : ''}</Popup>
              </CircleMarker>
            ))}
          </MapContainer>
          <p className="muted">Village-level points only; no farm locations are stored. Orange = in selected group.</p>
        </article>
      </div>
      {chosen && <article className="card"><h3>Reports in batch {chosen.batch}</h3><IncidentTable items={incidents.filter((i) => inCluster.has(i.id))} onOpen={onOpen} t={t} showFarmer /></article>}
    </>
  )
}

function QueueView({ incidents, onOpen }: { incidents: Incident[]; onOpen: (id: number) => void }) {
  const { t } = useApp()
  const [filter, setFilter] = useState('open')
  const items = incidents.filter((i) => (filter === 'all' ? true : filter === 'open' ? i.status !== 'closed' : i.status === filter))
  return (
    <main className="card">
      <div className="row between">
        <h2>{t('queue')} ({items.length})</h2>
        <select value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="open">Open</option><option value="all">All</option>
          {['submitted', ...REVIEW_STATUSES].map((s) => <option key={s} value={s}>{t(`s_${s}`)}</option>)}
        </select>
      </div>
      <IncidentTable items={items} onOpen={onOpen} t={t} showFarmer />
    </main>
  )
}

function AggregateView() {
  const { t } = useApp()
  const [rows, setRows] = useState<{ district: string; crop: string; symptom: string; reports: number }[]>([])
  useEffect(() => { api('/api/aggregate').then(setRows) }, [])
  return (
    <main className="card">
      <h2>{t('aggregate')}</h2>
      <p className="muted">Only reports whose farmers allowed anonymous counting. No names or farm details.</p>
      <table className="table"><thead><tr><th>District</th><th>{t('crop')}</th><th>{t('symptom')}</th><th>{t('reports')}</th></tr></thead>
        <tbody>{rows.map((r, n) => <tr key={n}><td>{r.district}</td><td>{r.crop}</td><td>{t(`y_${r.symptom}`)}</td><td>{r.reports}</td></tr>)}</tbody></table>
    </main>
  )
}

function AuditView() {
  const [rows, setRows] = useState<AuditEv[]>([])
  useEffect(() => { api<AuditEv[]>('/api/audit').then(setRows) }, [])
  return (
    <main className="card">
      <h2>Audit log</h2>
      <p className="muted">Append-only. Corrections appear as new events; nothing is edited or deleted.</p>
      <div className="table-wrap">
        <table className="table"><thead><tr><th>Time</th><th>Actor</th><th>Entity</th><th>Action</th><th>Details</th></tr></thead>
          <tbody>{rows.map((e) => <tr key={e.id}><td>{new Date(e.ts).toLocaleString()}</td><td>{e.actor_role} #{e.actor_id}</td><td>{e.entity} #{e.entity_id}</td><td>{e.action.replace(/_/g, ' ')}</td><td><code className="json">{JSON.stringify(e.data)}</code></td></tr>)}</tbody></table>
      </div>
    </main>
  )
}
