import { useCallback, useEffect, useRef, useState } from 'react'
import { api, setUnauthorizedHandler, type Mode, type ScanSummary, type Status } from './api'
import { Activity } from './Activity'
import { Inbox } from './Inbox'
import { ScanReview } from './ScanReview'
import { SettingsPanel } from './Settings'
import { Badge, Button, inputCls, Modal } from './ui'

export type Notify = (msg: string, tone?: 'ok' | 'err') => void

function Login({ onDone }: { onDone: () => void }) {
  const [pw, setPw] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  return (
    <div className="min-h-screen flex items-center justify-center p-4">
      <form
        className="w-full max-w-xs rounded-lg border border-zinc-200 bg-white p-5 shadow-sm"
        onSubmit={async (e) => {
          e.preventDefault()
          setBusy(true)
          setErr('')
          try {
            await api('/login', { body: { password: pw } })
            onDone()
          } catch (e) {
            setErr((e as Error).message)
          } finally {
            setBusy(false)
          }
        }}
      >
        <div className="mb-4">
          <div className="font-semibold text-base">WhatSpam</div>
          <div className="text-xs text-zinc-500">WhatsApp inbox cleaner</div>
        </div>
        <input type="password" autoFocus className={`${inputCls} w-full`} placeholder="Dashboard password" value={pw} onChange={(e) => setPw(e.target.value)} />
        {err && <div className="mt-2 text-xs text-red-600">{err}</div>}
        <Button variant="primary" className="mt-3 w-full justify-center" disabled={busy || !pw}>Sign in</Button>
      </form>
    </div>
  )
}

const MODES: { v: Mode; label: string }[] = [
  { v: 'off', label: 'Off' },
  { v: 'archive', label: 'Auto Archive' },
  { v: 'delete', label: 'Auto Delete' },
]

function ConnectionPill({ s, onClick }: { s: Status['whatsapp']; onClick: () => void }) {
  const map = {
    open: ['bg-emerald-500', 'Connected'],
    connecting: ['bg-amber-400 animate-pulse', 'Connecting…'],
    reconnecting: ['bg-amber-400 animate-pulse', 'Reconnecting…'],
    qr: ['bg-amber-400 animate-pulse', 'Waiting for QR scan'],
    idle: ['bg-zinc-400', 'Disconnected'],
    logged_out: ['bg-red-500', 'Logged out'],
  } as const
  const [dot, label] = map[s.state]
  return (
    <button onClick={onClick} className="flex items-center gap-2 rounded-md border border-zinc-200 bg-white px-2.5 h-8 hover:bg-zinc-50" title={s.lastError ?? undefined}>
      <span className={`h-2 w-2 rounded-full ${dot}`} />
      <span className="font-medium">{label}</span>
      {s.state === 'open' && s.me && <span className="text-zinc-500 hidden md:inline">{s.me.name ?? `+${s.me.id.split(/[:@]/)[0]}`}</span>}
    </button>
  )
}

function Stat({ label, value, hint }: { label: string; value: number; hint: string }) {
  return (
    <div className="rounded-lg border border-zinc-200 bg-white px-3 py-2.5" title={hint}>
      <div className="text-[11px] uppercase tracking-wide text-zinc-500">{label}</div>
      <div className="text-xl font-semibold tabular mt-0.5">{value.toLocaleString()}</div>
    </div>
  )
}

type View = 'inbox' | 'activity' | 'settings'

export default function App() {
  const [authed, setAuthed] = useState<boolean | null>(null)
  const [status, setStatus] = useState<Status | null>(null)
  const [view, setView] = useState<View>('inbox')
  const [qrOpen, setQrOpen] = useState(false)
  const [scan, setScan] = useState<{ summary: ScanSummary } | null>(null)
  const [scanning, setScanning] = useState(false)
  const [notice, setNotice] = useState<{ msg: string; tone: 'ok' | 'err' } | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const noticeTimer = useRef<number | undefined>(undefined)

  const notify: Notify = useCallback((msg, tone = 'ok') => {
    setNotice({ msg, tone })
    window.clearTimeout(noticeTimer.current)
    noticeTimer.current = window.setTimeout(() => setNotice(null), 4500)
  }, [])

  useEffect(() => {
    setUnauthorizedHandler(() => setAuthed(false))
    api<{ authenticated: boolean }>('/me').then((r) => setAuthed(r.authenticated)).catch(() => setAuthed(false))
  }, [])

  const loadStatus = useCallback(async () => {
    try {
      setStatus(await api<Status>('/status'))
    } catch {
      /* handled by 401 handler or transient */
    }
  }, [])

  useEffect(() => {
    if (!authed) return
    void loadStatus()
    const t = window.setInterval(loadStatus, 3000)
    return () => window.clearInterval(t)
  }, [authed, loadStatus])

  // Close the QR dialog automatically once connected.
  useEffect(() => {
    if (qrOpen && status?.whatsapp.state === 'open') {
      setQrOpen(false)
      notify('WhatsApp connected. Syncing chats…')
    }
  }, [qrOpen, status?.whatsapp.state, notify])

  if (authed === null) return null
  if (!authed) return <Login onDone={() => setAuthed(true)} />
  if (!status) return <div className="p-6 text-zinc-500">Loading…</div>

  const s = status.settings
  const wa = status.whatsapp
  const bump = () => {
    setRefreshKey((k) => k + 1)
    void loadStatus()
  }

  const setMode = async (mode: Mode) => {
    if (mode === s.mode) return
    if (mode === 'delete' && !s.deleteOptIn) {
      notify('Enable permanent deletion in Settings first.', 'err')
      setView('settings')
      return
    }
    if (mode === 'delete' && !window.confirm('Auto Delete permanently removes new confirmed promotional chats from this device and your phone. Continue?')) return
    try {
      await api('/settings', { method: 'PUT', body: { mode } })
      notify(mode === 'off' ? 'Automation off' : `${mode === 'archive' ? 'Auto Archive' : 'Auto Delete'} enabled for newly received messages`)
      bump()
    } catch (e) {
      notify((e as Error).message, 'err')
    }
  }

  const togglePause = async () => {
    await api('/settings', { method: 'PUT', body: { paused: !s.paused } })
    notify(s.paused ? 'Automation resumed' : 'Automation paused — no automatic changes will be made')
    bump()
  }

  const connect = async () => {
    setQrOpen(true)
    if (wa.state === 'idle' || wa.state === 'logged_out') {
      try {
        await api('/wa/connect', { body: {} })
        void loadStatus()
      } catch (e) {
        notify((e as Error).message, 'err')
      }
    }
  }

  const runScan = async () => {
    setScanning(true)
    try {
      const r = await api<{ summary: ScanSummary }>('/scan', { body: {} })
      setScan(r)
      bump()
    } catch (e) {
      notify((e as Error).message, 'err')
    } finally {
      setScanning(false)
    }
  }

  const syncing = wa.sync.phase === 'syncing'

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-40 border-b border-zinc-200 bg-white/90 backdrop-blur">
        <div className="mx-auto flex max-w-[1400px] flex-wrap items-center gap-2 px-4 py-2">
          <div className="mr-2 flex items-center gap-2">
            <div className="h-6 w-6 rounded-md bg-zinc-900 text-white grid place-items-center text-xs font-bold">W</div>
            <span className="font-semibold">WhatSpam</span>
          </div>
          <ConnectionPill s={wa} onClick={() => setQrOpen(true)} />
          {wa.state !== 'open' && (
            <Button variant="primary" onClick={connect}>{wa.state === 'qr' ? 'Show QR' : 'Connect / QR login'}</Button>
          )}
          <div className="flex-1" />
          <div className="flex rounded-md border border-zinc-200 bg-white p-0.5" role="radiogroup" aria-label="Automation mode">
            {MODES.map((m) => (
              <button
                key={m.v}
                role="radio"
                aria-checked={s.mode === m.v}
                onClick={() => void setMode(m.v)}
                className={`h-7 rounded px-2.5 text-[13px] font-medium ${s.mode === m.v ? (m.v === 'delete' ? 'bg-red-600 text-white' : 'bg-zinc-900 text-white') : 'text-zinc-600 hover:bg-zinc-100'}`}
              >
                {m.label}
              </button>
            ))}
          </div>
          <Button variant={s.paused ? 'danger' : 'secondary'} onClick={togglePause} title="Emergency pause: stops all automatic changes immediately">
            {s.paused ? '▶ Resume automation' : '❚❚ Pause'}
          </Button>
          <Button variant="primary" onClick={runScan} disabled={scanning}>{scanning ? 'Scanning…' : 'Scan Inbox'}</Button>
        </div>
      </header>

      <main className="mx-auto max-w-[1400px] space-y-3 px-4 py-4">
        {s.paused && s.mode !== 'off' && (
          <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-red-800">Automation is paused. New messages are still classified, but nothing is changed automatically.</div>
        )}
        {wa.state !== 'open' && wa.lastError && <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900">{wa.lastError}</div>}
        {syncing && (
          <div className="rounded-md border border-sky-200 bg-sky-50 px-3 py-2 text-sky-900">
            Syncing chat history from your phone{wa.sync.progress != null ? ` (${wa.sync.progress}%)` : ''} — {wa.sync.chats.toLocaleString()} chats, {wa.sync.messages.toLocaleString()} messages so far. Scan results may be incomplete until sync finishes.
          </div>
        )}
        {status.ai.active && status.ai.pending > 0 && (
          <div className="rounded-md border border-violet-200 bg-violet-50 px-3 py-2 text-violet-900">AI is classifying {status.ai.pending} message(s). Affected chats are preserved until classification finishes.</div>
        )}

        <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
          <Stat label="Messages scanned" value={status.stats.messagesScanned} hint="Incoming messages classified" />
          <Stat label="Promotions detected" value={status.stats.promotionsDetected} hint="Chats currently classified promotional" />
          <Stat label="Chats cleaned" value={status.stats.chatsCleaned} hint="Chats archived or deleted by WhatSpam" />
          <Stat label="Important protected" value={status.stats.importantProtected} hint="Transactional messages that block cleanup" />
        </div>

        <nav className="flex items-center gap-1 border-b border-zinc-200">
          {(['inbox', 'activity', 'settings'] as View[]).map((v) => (
            <button
              key={v}
              onClick={() => setView(v)}
              className={`-mb-px border-b-2 px-3 py-2 font-medium capitalize ${view === v ? 'border-zinc-900 text-zinc-900' : 'border-transparent text-zinc-500 hover:text-zinc-800'}`}
            >
              {v === 'activity' ? 'Activity log' : v}
              {v === 'activity' && (status.queue.pending ?? 0) > 0 && <Badge tone="amber">{status.queue.pending} queued</Badge>}
            </button>
          ))}
          <div className="flex-1" />
          <span className="pb-1 text-xs text-zinc-500">
            AI: {status.ai.active ? <span className="text-violet-700">{status.ai.model}</span> : 'off (local rules)'}
          </span>
        </nav>

        {view === 'inbox' && <Inbox status={status} refreshKey={refreshKey} onChanged={bump} notify={notify} />}
        {view === 'activity' && <Activity refreshKey={refreshKey} onChanged={bump} notify={notify} />}
        {view === 'settings' && <SettingsPanel status={status} onChanged={bump} notify={notify} />}
      </main>

      <Modal open={qrOpen} onClose={() => setQrOpen(false)} title="WhatsApp connection">
        <div className="space-y-3 p-4">
          {wa.state === 'open' ? (
            <p>Connected{wa.me ? ` as ${wa.me.name ?? wa.me.id.split(/[:@]/)[0]}` : ''}.</p>
          ) : wa.qr ? (
            <>
              <img src={wa.qr} alt="WhatsApp login QR code" className="mx-auto h-64 w-64 rounded border border-zinc-200" />
              <ol className="list-decimal space-y-0.5 pl-5 text-zinc-600">
                <li>Open WhatsApp on your phone</li>
                <li>Settings → Linked devices → Link a device</li>
                <li>Scan this code. It refreshes automatically.</li>
              </ol>
            </>
          ) : wa.state === 'connecting' || wa.state === 'reconnecting' ? (
            <p className="text-zinc-600">Connecting to WhatsApp…</p>
          ) : (
            <div className="space-y-2">
              <p className="text-zinc-600">Not connected. {wa.lastError}</p>
              <Button variant="primary" onClick={connect}>Connect and show QR</Button>
            </div>
          )}
          <p className="text-xs text-zinc-500">The session is stored on this server, so restarts reconnect without scanning again.</p>
        </div>
      </Modal>

      {scan && <ScanReview summary={scan.summary} syncing={syncing} deleteEnabled={s.deleteOptIn} onClose={() => { setScan(null); bump() }} notify={notify} onChanged={bump} />}

      {notice && (
        <div className={`fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-md px-3 py-2 text-white shadow-lg ${notice.tone === 'err' ? 'bg-red-600' : 'bg-zinc-900'}`} role="status">
          {notice.msg}
        </div>
      )}
    </div>
  )
}
