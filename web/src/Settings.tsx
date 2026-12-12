import { useCallback, useEffect, useState } from 'react'
import { api, fullTime, type AiInfo, type Rule, type Settings, type Status } from './api'
import type { Notify } from './App'
import { Badge, Button, inputCls, Section, Toggle } from './ui'

function KeywordEditor({ label, hint, values, onSave }: { label: string; hint: string; values: string[]; onSave: (v: string[]) => Promise<void> }) {
  const [text, setText] = useState(values.join(', '))
  useEffect(() => setText(values.join(', ')), [values])
  const parsed = text.split(/[,\n]/).map((s) => s.trim()).filter(Boolean)
  const dirty = parsed.join('|') !== values.join('|')
  return (
    <div className="py-2">
      <div className="font-medium text-zinc-800">{label}</div>
      <div className="text-xs text-zinc-500 mb-1.5">{hint}</div>
      <textarea className={`${inputCls} h-16 w-full py-1.5`} value={text} onChange={(e) => setText(e.target.value)} placeholder="comma separated" />
      {dirty && <Button size="sm" variant="primary" className="mt-1" onClick={() => void onSave(parsed)}>Save & reclassify</Button>}
    </div>
  )
}

function Rules({ notify, onChanged }: { notify: Notify; onChanged: () => void }) {
  const [rules, setRules] = useState<Rule[]>([])
  const [kind, setKind] = useState<Rule['kind']>('name')
  const [pattern, setPattern] = useState('')
  const [action, setAction] = useState<Rule['action']>('archive')
  const load = useCallback(async () => setRules((await api<{ rules: Rule[] }>('/rules')).rules), [])
  useEffect(() => void load(), [load])

  const add = async () => {
    try {
      await api('/rules', { body: { kind, pattern, action } })
      setPattern('')
      notify('Rule saved; chats reclassified')
      void load()
      onChanged()
    } catch (e) {
      notify((e as Error).message, 'err')
    }
  }
  const del = async (id: number) => {
    await api(`/rules/${id}`, { method: 'DELETE' })
    void load()
    onChanged()
  }
  const label = { keep: 'Always keep', archive: 'Always archive promotions', review: 'Always review' }
  const kindLabel = { sender: 'Number / ID', name: 'Business name', keyword: 'Message keyword' }

  return (
    <div className="py-2 space-y-2">
      <div className="flex flex-wrap gap-2">
        <select className={inputCls} value={kind} onChange={(e) => setKind(e.target.value as Rule['kind'])}>
          {Object.entries(kindLabel).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <input
          className={`${inputCls} flex-1 min-w-40`}
          placeholder={kind === 'sender' ? '+91 98xxxxxxxx or 1234@lid' : kind === 'name' ? 'e.g. GIVA' : 'e.g. jewellery'}
          value={pattern}
          onChange={(e) => setPattern(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && pattern.trim().length > 1 && void add()}
        />
        <select className={inputCls} value={action} onChange={(e) => setAction(e.target.value as Rule['action'])}>
          {Object.entries(label).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <Button variant="primary" disabled={pattern.trim().length < 2} onClick={add}>Add rule</Button>
      </div>
      <p className="text-xs text-zinc-500">
        Name and keyword rules match across different numbers, but business names are not proof of identity: they never override important-message, contact or group protection. Number rules can override contact/replied protection, never important-message protection.
      </p>
      <ul className="divide-y divide-zinc-100 rounded-md border border-zinc-200">
        {rules.map((r) => (
          <li key={r.id} className="flex items-center gap-2 px-2.5 py-1.5">
            <Badge>{kindLabel[r.kind]}</Badge>
            <span className="font-medium">{r.pattern}</span>
            <span className="text-zinc-400">→</span>
            <Badge tone={r.action === 'keep' ? 'green' : r.action === 'archive' ? 'amber' : 'blue'}>{label[r.action]}</Badge>
            <div className="flex-1" />
            <Button size="sm" variant="ghost" onClick={() => del(r.id)}>Remove</Button>
          </li>
        ))}
        {!rules.length && <li className="px-2.5 py-3 text-zinc-500">No sender rules yet.</li>}
      </ul>
    </div>
  )
}

function AiSection({ notify, onChanged }: { notify: Notify; onChanged: () => void }) {
  const [info, setInfo] = useState<AiInfo | null>(null)
  const [key, setKey] = useState('')
  const [customModel, setCustomModel] = useState('')
  const [testing, setTesting] = useState(false)
  const [test, setTest] = useState<{ ok: boolean; message: string; latencyMs?: number; results?: { text: string; category: string; confidence: number; reason: string }[] } | null>(null)
  const load = useCallback(async () => setInfo(await api<AiInfo>('/ai')), [])
  useEffect(() => {
    void load()
    const t = window.setInterval(() => void load(), 5000)
    return () => window.clearInterval(t)
  }, [load])
  if (!info) return null

  const put = async (body: Record<string, unknown>) => {
    try {
      setInfo(await api<AiInfo>('/ai', { method: 'PUT', body }))
      onChanged()
    } catch (e) {
      notify((e as Error).message, 'err')
    }
  }
  const s = info.stats
  const model = info.effective.model
  const isKnown = info.models.includes(model)

  return (
    <Section
      title="AI classification (Gemini)"
      description="Optional. Redacted text of unprotected messages is sent to Google's Gemini API. Protected chats, OTPs and locally-detected transactional messages are never sent. The model only advises; local rules decide every action."
      right={<Badge tone={info.effective.active ? 'green' : 'zinc'}>{info.effective.active ? 'Active' : info.effective.reason}</Badge>}
    >
      {!info.allowedByEnv && <div className="my-2 rounded-md bg-zinc-100 px-3 py-2 text-zinc-600">Disabled on the server (AI_CLASSIFICATION_ENABLED=false).</div>}
      <Toggle
        label="I consent to sending redacted message text to Google Gemini"
        hint="Phone numbers, account numbers, OTPs, emails and link paths are redacted first. Never full chat histories or attachments."
        checked={info.settings.consent}
        disabled={!info.allowedByEnv}
        onChange={(v) => put({ consent: v })}
      />
      <Toggle label="Enable AI classification" checked={info.settings.enabled} disabled={!info.settings.consent || !info.allowedByEnv} onChange={(v) => put({ enabled: v })} />
      <div className="grid gap-3 py-2 md:grid-cols-2">
        <div>
          <div className="font-medium text-zinc-800">Gemini API key</div>
          <div className="text-xs text-zinc-500 mb-1">{info.settings.apiKeySet ? `Saved (${info.settings.apiKeyHint}). Stored server-side only.` : 'Uses GEMINI_API_KEY from the environment if not set here.'}</div>
          <div className="flex gap-2">
            <input type="password" autoComplete="off" className={`${inputCls} flex-1`} placeholder="Paste API key" value={key} onChange={(e) => setKey(e.target.value)} />
            <Button disabled={!key} onClick={async () => { await put({ apiKey: key }); setKey('') }}>Save</Button>
            {info.settings.apiKeySet && <Button variant="ghost" onClick={() => put({ apiKey: '' })}>Clear</Button>}
          </div>
        </div>
        <div>
          <div className="font-medium text-zinc-800">Model</div>
          <div className="text-xs text-zinc-500 mb-1">Default: gemini-3.5-flash-lite (minimal thinking, JSON output).</div>
          <div className="flex flex-wrap gap-2">
            <select className={`${inputCls} w-full`} value={isKnown ? model : '__custom'} onChange={(e) => e.target.value !== '__custom' && put({ model: e.target.value })}>
              {info.models.map((m) => <option key={m} value={m}>{m}</option>)}
              <option value="__custom">{isKnown ? 'Custom…' : model}</option>
            </select>
            <input className={`${inputCls} min-w-0 flex-1`} placeholder="custom model id" value={customModel} onChange={(e) => setCustomModel(e.target.value)} />
            <Button disabled={!customModel} onClick={async () => { await put({ model: customModel }); setCustomModel('') }}>Use</Button>
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 py-2">
        <Button
          disabled={testing}
          onClick={async () => {
            setTesting(true)
            try {
              setTest(await api('/ai/test', { body: {} }))
            } finally {
              setTesting(false)
              void load()
            }
          }}
        >
          {testing ? 'Testing…' : 'Test API connection'}
        </Button>
        {s.check && <span className={`text-xs ${s.check.ok ? 'text-emerald-700' : 'text-red-600'}`}>Model check: {s.check.message} ({fullTime(s.check.at)})</span>}
      </div>
      {test && (
        <div className={`mb-2 rounded-md border px-3 py-2 text-xs ${test.ok ? 'border-emerald-200 bg-emerald-50' : 'border-red-200 bg-red-50'}`}>
          <div className="font-medium">{test.message}{test.latencyMs ? ` · ${test.latencyMs} ms` : ''}</div>
          {test.results?.map((r) => (
            <div key={r.text} className="mt-1">“{r.text}” → <b>{r.category}</b> ({Math.round(r.confidence * 100)}%) — {r.reason}</div>
          ))}
        </div>
      )}
      <div className="grid grid-cols-2 gap-2 py-2 sm:grid-cols-3 lg:grid-cols-6">
        {[
          ['Messages classified', s.messagesClassified.toLocaleString()],
          ['API requests', s.requests.toLocaleString()],
          ['Tokens (in / out)', `${s.inputTokens.toLocaleString()} / ${s.outputTokens.toLocaleString()}`],
          ['Estimated cost', s.pricingKnown ? `$${s.costUsd.toFixed(4)}` : `$${s.costUsd.toFixed(4)}+ (unknown model pricing)`],
          ['Cache hits', s.cacheHits.toLocaleString()],
          ['Errors', s.errors.toLocaleString()],
        ].map(([k, v]) => (
          <div key={k} className="rounded-md border border-zinc-200 px-2.5 py-1.5">
            <div className="text-[11px] uppercase text-zinc-500">{k}</div>
            <div className="font-semibold tabular">{v}</div>
          </div>
        ))}
      </div>
      {s.lastError && <div className="pb-2 text-xs text-red-600">Last error ({fullTime(s.lastErrorAt)}): {s.lastError}</div>}
      <div className="pb-2 text-xs text-zinc-500">{info.pending} message(s) waiting for AI. <button className="underline" onClick={async () => setInfo(await api<AiInfo>('/ai/reset-stats', { body: {} }))}>Reset counters</button></div>
    </Section>
  )
}

export function SettingsPanel({ status, onChanged, notify }: { status: Status; onChanged: () => void; notify: Notify }) {
  const s = status.settings
  const [deletePhrase, setDeletePhrase] = useState('')

  const put = async (body: Partial<Settings> & { confirm?: string }, msg?: string) => {
    try {
      await api('/settings', { method: 'PUT', body })
      if (msg) notify(msg)
      onChanged()
    } catch (e) {
      notify((e as Error).message, 'err')
    }
  }

  const wa = status.whatsapp

  return (
    <div className="grid gap-3 lg:grid-cols-2">
      <div className="space-y-3">
        <Section title="Automatic cleanup" description="Automation only acts on messages received after it is enabled. Existing chats are cleaned only through Scan Inbox.">
          <div className="py-2">
            <div className="font-medium text-zinc-800 mb-1">Mode</div>
            <select className={inputCls} value={s.mode} onChange={(e) => put({ mode: e.target.value as Settings['mode'] }, 'Mode updated')}>
              <option value="off">Off — classify only</option>
              <option value="archive">Auto Archive confirmed promotions</option>
              <option value="delete" disabled={!s.deleteOptIn}>Auto Delete confirmed promotions{s.deleteOptIn ? '' : ' (enable below first)'}</option>
            </select>
          </div>
          <Toggle label="Mute archived promotional chats" hint="Also mutes chats when WhatSpam archives them as promotional." checked={s.muteArchived} onChange={(v) => put({ muteArchived: v })} />
          <Toggle label="Protect saved contacts" hint="Never touch chats with people saved in your phone's contacts." checked={s.protectContacts} onChange={(v) => put({ protectContacts: v })} />
          <Toggle label="Protect groups" hint="Never touch group chats." checked={s.protectGroups} onChange={(v) => put({ protectGroups: v })} />
          <Toggle label="Emergency pause" hint="Stops all automatic changes. Manual actions still run." checked={s.paused} onChange={(v) => put({ paused: v })} />
        </Section>

        <Section title="Permanent deletion" description='Deletes chats from your account only ("Delete chat"). Never deletes messages for everyone. Unproven with every WhatsApp version: test on a disposable chat first.'>
          {s.deleteOptIn ? (
            <div className="flex items-center justify-between py-2">
              <Badge tone="red">Enabled</Badge>
              <Button variant="secondary" onClick={() => put({ deleteOptIn: false }, 'Permanent deletion disabled')}>Disable</Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2 py-2">
              <input className={`${inputCls} w-48`} placeholder="Type DELETE to opt in" value={deletePhrase} onChange={(e) => setDeletePhrase(e.target.value)} />
              <Button variant="danger" disabled={deletePhrase !== 'DELETE'} onClick={async () => { await put({ deleteOptIn: true, confirm: deletePhrase }, 'Permanent deletion enabled'); setDeletePhrase('') }}>
                Enable deletion
              </Button>
            </div>
          )}
        </Section>

        <Section title="Keywords" description="Matched as whole words, case-insensitive. Protected keywords always win.">
          <KeywordEditor label="Custom promotional keywords" hint="e.g. brand names that spam you" values={s.promoKeywords} onSave={(v) => put({ promoKeywords: v }, 'Promotional keywords saved')} />
          <KeywordEditor label="Custom protected keywords" hint="Messages containing these are always treated as important" values={s.protectedKeywords} onSave={(v) => put({ protectedKeywords: v }, 'Protected keywords saved')} />
        </Section>

        <Section title="WhatsApp session">
          <div className="flex flex-wrap items-center gap-2 py-2">
            <span className="text-zinc-600">State: <b>{wa.state}</b>{wa.me ? ` · ${wa.me.name ?? ''} +${wa.me.id.split(/[:@]/)[0]}` : ''}</span>
            <div className="flex-1" />
            {wa.state === 'open' || wa.state === 'reconnecting' || wa.state === 'connecting' || wa.state === 'qr' ? (
              <Button onClick={() => api('/wa/disconnect', { body: {} }).then(onChanged)}>Disconnect</Button>
            ) : (
              <Button onClick={() => api('/wa/connect', { body: {} }).then(onChanged)}>Reconnect</Button>
            )}
            <Button
              variant="danger"
              onClick={async () => {
                if (!window.confirm('Unlink this device from WhatsApp and delete the stored session? You will need to scan a QR code again.')) return
                await api('/wa/logout', { body: { confirm: true } })
                onChanged()
              }}
            >
              Unlink device
            </Button>
          </div>
          <p className="pb-2 text-xs text-zinc-500">Disconnect keeps the session (reconnect without QR). Unlink removes it from Linked devices on your phone.</p>
        </Section>
      </div>
      <div className="space-y-3">
        <Section title="Sender preferences" description="Persistent rules by number, business name or keyword.">
          <Rules notify={notify} onChanged={onChanged} />
        </Section>
        <AiSection notify={notify} onChanged={onChanged} />
      </div>
    </div>
  )
}
