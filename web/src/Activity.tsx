import { useCallback, useEffect, useState } from 'react'
import { api, fullTime, timeAgo, type ActionRow } from './api'
import type { Notify } from './App'
import { Badge, Button } from './ui'

const TONE = { done: 'green', failed: 'red', skipped: 'zinc', pending: 'amber', running: 'amber' } as const

export function Activity({ refreshKey, onChanged, notify }: { refreshKey: number; onChanged: () => void; notify: Notify }) {
  const [rows, setRows] = useState<ActionRow[]>([])
  const [counts, setCounts] = useState<Record<string, number>>({})

  const load = useCallback(async () => {
    const r = await api<{ actions: ActionRow[]; counts: Record<string, number> }>('/actions?limit=300')
    setRows(r.actions)
    setCounts(r.counts)
  }, [])

  useEffect(() => void load(), [load, refreshKey])
  useEffect(() => {
    const t = window.setInterval(() => void load(), 3000)
    return () => window.clearInterval(t)
  }, [load])

  const cancel = async () => {
    const r = await api<{ cancelled: number }>('/actions/cancel-pending', { body: {} })
    notify(`${r.cancelled} pending operation(s) cancelled`)
    onChanged()
    void load()
  }

  return (
    <div className="rounded-lg border border-zinc-200 bg-white">
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-100 px-3 py-2">
        <Badge tone="green">{counts.done ?? 0} done</Badge>
        <Badge tone="red">{counts.failed ?? 0} failed</Badge>
        <Badge>{counts.skipped ?? 0} skipped</Badge>
        <Badge tone="amber">{(counts.pending ?? 0) + (counts.running ?? 0)} queued</Badge>
        <div className="flex-1" />
        {(counts.pending ?? 0) > 0 && <Button size="sm" variant="danger" onClick={cancel}>Cancel pending</Button>}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-left">
          <thead className="border-b border-zinc-100 text-[11px] uppercase tracking-wide text-zinc-500">
            <tr>
              <th className="px-3 py-2 font-medium">Sender</th>
              <th className="py-2 pr-3 font-medium">Action</th>
              <th className="py-2 pr-3 font-medium">Reason</th>
              <th className="py-2 pr-3 font-medium">Time</th>
              <th className="py-2 pr-3 font-medium">Result</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-b border-zinc-50 align-top">
                <td className="px-3 py-2 font-medium">{r.chat_name ?? r.chat_jid.split('@')[0]}</td>
                <td className="py-2 pr-3">
                  <span className="capitalize">{r.action}</span> <span className="text-xs text-zinc-400">· {r.source}</span>
                </td>
                <td className="py-2 pr-3 text-xs text-zinc-500 max-w-md">{r.reason}</td>
                <td className="py-2 pr-3 text-xs text-zinc-500" title={fullTime(r.updated_at)}>{timeAgo(r.updated_at)}</td>
                <td className="py-2 pr-3">
                  <Badge tone={TONE[r.status]}>{r.status === 'done' ? 'success' : r.status}</Badge>
                  {r.error && <div className="mt-0.5 text-xs text-zinc-500">{r.error}</div>}
                  {r.attempts > 1 && <div className="text-xs text-zinc-400">{r.attempts} attempts</div>}
                </td>
              </tr>
            ))}
            {!rows.length && (
              <tr><td colSpan={5} className="px-3 py-10 text-center text-zinc-500">No operations yet.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}
