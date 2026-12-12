import { useCallback, useEffect, useState } from 'react'
import { api, timeAgo, type ActionRow, type ActionType, type Chat, type ScanSummary } from './api'
import type { Notify } from './App'
import { Badge, Button, DeleteConfirm, Modal } from './ui'

/** Review proposals from "Scan Inbox", approve archive/delete, then watch per-chat results. */
export function ScanReview({ summary, syncing, deleteEnabled, onClose, notify, onChanged }: {
  summary: ScanSummary
  syncing: boolean
  deleteEnabled: boolean
  onClose: () => void
  notify: Notify
  onChanged: () => void
}) {
  const [proposals, setProposals] = useState<Chat[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [batch, setBatch] = useState<string | null>(null)
  const [results, setResults] = useState<ActionRow[]>([])
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [loaded, setLoaded] = useState(false)

  const loadProposals = useCallback(async () => {
    const r = await api<{ chats: Chat[] }>('/chats?tab=proposals&limit=500')
    setProposals(r.chats)
    setLoaded(true)
  }, [])

  useEffect(() => void loadProposals(), [loadProposals])
  // While AI is still classifying, proposals can change; refresh until execution starts.
  useEffect(() => {
    if (batch) return
    const t = window.setInterval(() => void loadProposals(), 5000)
    return () => window.clearInterval(t)
  }, [batch, loadProposals])

  useEffect(() => {
    if (!batch) return
    const poll = async () => {
      const r = await api<{ actions: ActionRow[] }>(`/actions?batch=${batch}`)
      setResults(r.actions)
    }
    void poll()
    const t = window.setInterval(poll, 2000)
    return () => window.clearInterval(t)
  }, [batch])

  const execute = async (action: ActionType, confirm?: string) => {
    try {
      const r = await api<{ batchId: string }>('/actions', { body: { action, jids: [...selected], source: 'scan', confirm } })
      setBatch(r.batchId)
      onChanged()
    } catch (e) {
      notify((e as Error).message, 'err')
    }
  }

  const allSelected = proposals.length > 0 && proposals.every((p) => selected.has(p.jid))
  const toggle = (jid: string) => {
    const n = new Set(selected)
    if (n.has(jid)) n.delete(jid)
    else n.add(jid)
    setSelected(n)
  }

  const count = (s: ActionRow['status'][]) => results.filter((r) => s.includes(r.status)).length
  const done = count(['done'])
  const failed = count(['failed'])
  const skipped = count(['skipped'])
  const pending = count(['pending', 'running'])

  return (
    <Modal open onClose={onClose} title="Inbox scan" wide>
      <div className="space-y-3 p-4">
        <div className="grid grid-cols-3 gap-2 text-center sm:grid-cols-6">
          {[
            ['Chats', summary.chats],
            ['Promotional', summary.promotional],
            ['Important', summary.important],
            ['Personal', summary.personal],
            ['Unknown', summary.unknown],
            ['Proposed', proposals.length],
          ].map(([k, v]) => (
            <div key={k} className="rounded-md border border-zinc-200 py-1.5">
              <div className="text-[11px] uppercase text-zinc-500">{k}</div>
              <div className="font-semibold tabular">{v}</div>
            </div>
          ))}
        </div>
        {(syncing || summary.historyIncomplete > 0) && (
          <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900">
            History is incomplete{syncing ? ' (sync still in progress)' : ''}: {summary.historyIncomplete} chat(s) have no synced messages and are not proposed. Run the scan again later to include them.
          </div>
        )}
        {summary.aiQueued > 0 && (
          <div className="rounded-md border border-violet-200 bg-violet-50 px-3 py-2 text-violet-900">
            {summary.aiQueued} message(s) queued for AI classification. This list refreshes as results arrive.
          </div>
        )}
        <p className="text-zinc-600">Nothing has been changed. Select the conversations to clean up. Protected chats (contacts, groups, important messages, chats you replied to) are never proposed.</p>

        {!batch ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={allSelected} onChange={() => setSelected(allSelected ? new Set() : new Set(proposals.map((p) => p.jid)))} />
                Select all
              </label>
              <span className="text-zinc-500">{selected.size} selected</span>
              <div className="flex-1" />
              <Button variant="primary" disabled={!selected.size} onClick={() => execute('archive')}>Archive selected</Button>
              {deleteEnabled && <Button variant="danger" disabled={!selected.size} onClick={() => setConfirmDelete(true)}>Delete selected…</Button>}
            </div>
            <div className="max-h-[45vh] overflow-auto rounded-md border border-zinc-200">
              <table className="w-full table-fixed text-left">
                <tbody>
                  {proposals.map((p) => (
                    <tr key={p.jid} className="border-b border-zinc-50 align-top hover:bg-zinc-50">
                      <td className="w-8 px-2 py-1.5"><input type="checkbox" checked={selected.has(p.jid)} onChange={() => toggle(p.jid)} aria-label={`Select ${p.name}`} /></td>
                      <td className="w-48 py-1.5 pr-2 font-medium"><div className="truncate" title={p.phone ? `+${p.phone}` : undefined}>{p.name}</div></td>
                      <td className="py-1.5 pr-2 text-zinc-600"><div className="line-clamp-1">{p.preview}</div><div className="text-xs text-zinc-400 line-clamp-1">{p.reason}</div></td>
                      <td className="w-20 whitespace-nowrap py-1.5 pr-2 text-xs text-zinc-500">{timeAgo(p.lastTs)}</td>
                      <td className="w-28 py-1.5 pr-2">{p.autoEligible ? <Badge tone="amber">Confirmed</Badge> : <Badge>Likely</Badge>}</td>
                    </tr>
                  ))}
                  {loaded && !proposals.length && (
                    <tr><td className="px-3 py-8 text-center text-zinc-500">No promotional conversations to clean up.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <>
            <div className="flex flex-wrap gap-2">
              <Badge tone="green">{done} succeeded</Badge>
              <Badge tone="red">{failed} failed</Badge>
              <Badge>{skipped} skipped</Badge>
              {pending > 0 && <Badge tone="amber">{pending} in progress</Badge>}
            </div>
            <div className="max-h-[45vh] overflow-auto rounded-md border border-zinc-200">
              <table className="w-full text-left">
                <tbody>
                  {results.map((r) => (
                    <tr key={r.id} className="border-b border-zinc-50">
                      <td className="px-2 py-1.5 font-medium">{r.chat_name ?? r.chat_jid}</td>
                      <td className="py-1.5 pr-2 capitalize">{r.action}</td>
                      <td className="py-1.5 pr-2">
                        <Badge tone={r.status === 'done' ? 'green' : r.status === 'failed' ? 'red' : r.status === 'skipped' ? 'zinc' : 'amber'}>{r.status}</Badge>
                      </td>
                      <td className="py-1.5 pr-2 text-xs text-zinc-500">{r.error}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="text-xs text-zinc-500">Operations run one at a time to avoid WhatsApp rate limits. You can close this window; progress continues in the Activity log.</p>
          </>
        )}
        <div className="flex justify-end">
          <Button onClick={onClose}>Close</Button>
        </div>
      </div>
      {confirmDelete && (
        <DeleteConfirm
          count={selected.size}
          onCancel={() => setConfirmDelete(false)}
          onConfirm={(phrase) => {
            setConfirmDelete(false)
            void execute('delete', phrase)
          }}
        />
      )}
    </Modal>
  )
}
