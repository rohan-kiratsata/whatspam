import { useCallback, useEffect, useMemo, useState } from 'react'
import { api, fullTime, timeAgo, type ActionType, type Chat, type Status } from './api'
import type { Notify } from './App'
import { Badge, Button, CategoryBadge, DeleteConfirm, inputCls } from './ui'

const TABS = [
  { k: 'all', label: 'All' },
  { k: 'promotional', label: 'Promotional' },
  { k: 'important', label: 'Important' },
  { k: 'personal', label: 'Personal' },
  { k: 'unknown', label: 'Unknown' },
  { k: 'archived', label: 'Archived' },
] as const

const PAGE = 100

function StatusCell({ c }: { c: Chat }) {
  return (
    <div className="flex flex-wrap gap-1">
      {c.pendingAction && <Badge tone="amber">{c.pendingAction} queued</Badge>}
      {c.archived ? <Badge tone="blue" title={c.archivedByApp ? 'Archived by WhatSpam' : 'Archived on your phone'}>Archived{c.archivedByApp ? ' ·W' : ''}</Badge> : !c.pendingAction && <Badge>Inbox</Badge>}
      {c.muted && <Badge>Muted</Badge>}
      {c.isProtected && <Badge tone="green" title="Never modified automatically">Protected</Badge>}
      {c.historyIncomplete && <Badge tone="amber" title="No message history synced for this chat yet">Incomplete history</Badge>}
    </div>
  )
}

export function Inbox({ status, refreshKey, onChanged, notify }: { status: Status; refreshKey: number; onChanged: () => void; notify: Notify }) {
  const [tab, setTab] = useState<string>('all')
  const [q, setQ] = useState('')
  const [query, setQuery] = useState('')
  const [chats, setChats] = useState<Chat[]>([])
  const [total, setTotal] = useState(0)
  const [limit, setLimit] = useState(PAGE)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState<string[] | null>(null)
  const deleteEnabled = status.settings.deleteOptIn

  useEffect(() => {
    const t = window.setTimeout(() => setQuery(q), 250)
    return () => window.clearTimeout(t)
  }, [q])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const r = await api<{ total: number; chats: Chat[] }>(`/chats?tab=${tab}&q=${encodeURIComponent(query)}&limit=${limit}`)
      setChats(r.chats)
      setTotal(r.total)
    } catch (e) {
      notify((e as Error).message, 'err')
    } finally {
      setLoading(false)
    }
  }, [tab, query, limit, notify])

  useEffect(() => void load(), [load, refreshKey])
  useEffect(() => {
    const t = window.setInterval(() => void load(), 6000)
    return () => window.clearInterval(t)
  }, [load])
  useEffect(() => setSelected(new Set()), [tab, query])

  const allSelected = chats.length > 0 && chats.every((c) => selected.has(c.jid))
  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(chats.map((c) => c.jid)))
  const toggle = (jid: string) => {
    const n = new Set(selected)
    if (n.has(jid)) n.delete(jid)
    else n.add(jid)
    setSelected(n)
  }

  const run = async (action: ActionType, jids: string[], confirm?: string) => {
    if (!jids.length) return
    try {
      const r = await api<{ results: { status: string; reason?: string }[] }>('/actions', { body: { action, jids, confirm } })
      const queued = r.results.filter((x) => x.status === 'queued').length
      const skipped = r.results.filter((x) => x.status !== 'queued')
      notify(`${queued} ${action} operation(s) queued${skipped.length ? `, ${skipped.length} skipped (${skipped[0].reason})` : ''}`, queued ? 'ok' : 'err')
      setSelected(new Set())
      onChanged()
    } catch (e) {
      notify((e as Error).message, 'err')
    }
  }

  const keep = async (c: Chat) => {
    try {
      await api(`/chats/${encodeURIComponent(c.jid)}/keep`, { body: {} })
      notify(`${c.name} will always be kept${c.archivedByApp ? ' and is being restored' : ''}`)
      onChanged()
    } catch (e) {
      notify((e as Error).message, 'err')
    }
  }

  const selChats = useMemo(() => chats.filter((c) => selected.has(c.jid)), [chats, selected])
  const anyArchived = selChats.some((c) => c.archived)
  const anyInbox = selChats.some((c) => !c.archived)

  return (
    <div className="rounded-lg border border-zinc-200 bg-white">
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-100 px-3 py-2">
        <div className="flex flex-wrap gap-0.5">
          {TABS.map((t) => (
            <button
              key={t.k}
              onClick={() => setTab(t.k)}
              className={`h-7 rounded px-2.5 font-medium ${tab === t.k ? 'bg-zinc-900 text-white' : 'text-zinc-600 hover:bg-zinc-100'}`}
            >
              {t.label}
              <span className={`ml-1.5 tabular text-xs ${tab === t.k ? 'text-zinc-300' : 'text-zinc-400'}`}>{status.tabCounts[t.k] ?? 0}</span>
            </button>
          ))}
        </div>
        <div className="flex-1" />
        <input className={`${inputCls} w-full sm:w-64`} placeholder="Search sender, number or text…" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>

      {selected.size > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-b border-zinc-100 bg-zinc-50 px-3 py-1.5">
          <span className="font-medium">{selected.size} selected</span>
          {anyInbox && <Button size="sm" onClick={() => run('archive', [...selected])}>Archive</Button>}
          {anyArchived && <Button size="sm" onClick={() => run('unarchive', [...selected])}>Restore</Button>}
          {deleteEnabled && <Button size="sm" variant="danger" onClick={() => setConfirmDelete([...selected])}>Delete…</Button>}
          <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>Clear</Button>
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="w-full table-fixed text-left">
          <colgroup>
            <col className="w-9" />
            <col className="w-[17%]" />
            <col />
            <col className="w-28" />
            <col className="w-[20%]" />
            <col className="w-24" />
            <col className="w-36" />
            <col className="w-44" />
          </colgroup>
          <thead className="border-b border-zinc-100 text-[11px] uppercase tracking-wide text-zinc-500">
            <tr>
              <th className="px-3 py-2"><input type="checkbox" checked={allSelected} onChange={toggleAll} aria-label="Select all" /></th>
              <th className="py-2 pr-3 font-medium">Sender</th>
              <th className="py-2 pr-3 font-medium">Latest message</th>
              <th className="py-2 pr-3 font-medium">Category</th>
              <th className="py-2 pr-3 font-medium">Reason</th>
              <th className="py-2 pr-3 font-medium">Received</th>
              <th className="py-2 pr-3 font-medium">Status</th>
              <th className="py-2 pr-3 font-medium text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {chats.map((c) => (
              <tr key={c.jid} className={`border-b border-zinc-50 align-top hover:bg-zinc-50 ${selected.has(c.jid) ? 'bg-sky-50/50' : ''}`}>
                <td className="px-3 py-2"><input type="checkbox" checked={selected.has(c.jid)} onChange={() => toggle(c.jid)} aria-label={`Select ${c.name}`} /></td>
                <td className="py-2 pr-3">
                  <div className="truncate font-medium" title={c.jid}>{c.name}</div>
                  <div className="truncate text-xs text-zinc-400">{c.isGroup ? 'Group' : c.phone ? (c.name === `+${c.phone}` ? 'No business name' : `+${c.phone}`) : 'Number hidden by WhatsApp'}</div>
                </td>
                <td className="py-2 pr-3 text-zinc-600"><div className="line-clamp-2 break-words">{c.preview ?? <span className="text-zinc-400">No messages synced</span>}</div></td>
                <td className="py-2 pr-3"><CategoryBadge c={c.category} /></td>
                <td className="py-2 pr-3 text-xs text-zinc-500"><div className="line-clamp-2" title={c.reason ?? ''}>{c.reason}</div></td>
                <td className="py-2 pr-3 text-xs text-zinc-500" title={fullTime(c.lastTs)}>{timeAgo(c.lastTs)}</td>
                <td className="py-2 pr-3"><StatusCell c={c} /></td>
                <td className="py-2 pr-3">
                  <div className="flex flex-wrap justify-end gap-1">
                    {c.archived ? (
                      <Button size="sm" onClick={() => run('unarchive', [c.jid])}>Restore</Button>
                    ) : (
                      <Button size="sm" onClick={() => run('archive', [c.jid])}>Archive</Button>
                    )}
                    {!c.isProtected && !c.isGroup && <Button size="sm" variant="ghost" onClick={() => keep(c)} title="Always keep this sender">Keep</Button>}
                    {deleteEnabled && c.category !== 'important' && !c.isProtected && (
                      <Button size="sm" variant="danger" onClick={() => setConfirmDelete([c.jid])}>Delete</Button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            {!chats.length && (
              <tr>
                <td colSpan={8} className="px-3 py-10 text-center text-zinc-500">
                  {loading ? 'Loading…' : status.whatsapp.state !== 'open' && status.tabCounts.all === 0 ? 'Connect WhatsApp to load your chats.' : 'No chats here.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="flex items-center justify-between px-3 py-2 text-xs text-zinc-500">
        <span>Showing {chats.length} of {total}</span>
        {chats.length < total && <Button size="sm" onClick={() => setLimit(limit + PAGE)}>Load more</Button>}
      </div>

      {confirmDelete && (
        <DeleteConfirm
          count={confirmDelete.length}
          onCancel={() => setConfirmDelete(null)}
          onConfirm={(phrase) => {
            void run('delete', confirmDelete, phrase)
            setConfirmDelete(null)
          }}
        />
      )}
    </div>
  )
}
