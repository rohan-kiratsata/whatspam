import { type ButtonHTMLAttributes, type ReactNode, useEffect, useState } from 'react'
import type { Category } from './api'

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger'

export function Button({ variant = 'secondary', size = 'md', className = '', ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: 'sm' | 'md' }) {
  const v: Record<Variant, string> = {
    primary: 'bg-zinc-900 text-white hover:bg-zinc-800 border-zinc-900',
    secondary: 'bg-white text-zinc-800 hover:bg-zinc-50 border-zinc-200',
    ghost: 'bg-transparent text-zinc-600 hover:bg-zinc-100 border-transparent',
    danger: 'bg-white text-red-600 hover:bg-red-50 border-red-200',
  }
  const s = size === 'sm' ? 'h-6 px-2 text-xs' : 'h-8 px-3 text-[13px]'
  return (
    <button
      {...p}
      className={`inline-flex items-center gap-1.5 rounded-md border font-medium whitespace-nowrap transition-colors disabled:opacity-40 disabled:pointer-events-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-zinc-400 ${v[variant]} ${s} ${className}`}
    />
  )
}

const CAT: Record<Category, string> = {
  promotional: 'bg-amber-50 text-amber-800 ring-amber-200',
  important: 'bg-sky-50 text-sky-800 ring-sky-200',
  personal: 'bg-emerald-50 text-emerald-800 ring-emerald-200',
  unknown: 'bg-zinc-100 text-zinc-600 ring-zinc-200',
}

export function CategoryBadge({ c }: { c: Category }) {
  return <span className={`inline-flex items-center rounded px-1.5 py-px text-[11px] font-medium capitalize ring-1 ring-inset ${CAT[c]}`}>{c}</span>
}

export function Badge({ children, tone = 'zinc', title }: { children: ReactNode; tone?: 'zinc' | 'green' | 'red' | 'amber' | 'blue'; title?: string }) {
  const t = {
    zinc: 'bg-zinc-100 text-zinc-600',
    green: 'bg-emerald-50 text-emerald-700',
    red: 'bg-red-50 text-red-700',
    amber: 'bg-amber-50 text-amber-700',
    blue: 'bg-sky-50 text-sky-700',
  }[tone]
  return <span title={title} className={`inline-flex items-center rounded px-1.5 py-px text-[11px] font-medium ${t}`}>{children}</span>
}

export function Toggle({ checked, onChange, label, hint, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string; disabled?: boolean }) {
  return (
    <label className={`flex items-start justify-between gap-4 py-2 ${disabled ? 'opacity-50' : 'cursor-pointer'}`}>
      <span>
        <span className="block font-medium text-zinc-800">{label}</span>
        {hint && <span className="block text-xs text-zinc-500 mt-0.5">{hint}</span>}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`relative mt-0.5 h-5 w-9 shrink-0 rounded-full transition-colors ${checked ? 'bg-zinc-900' : 'bg-zinc-300'}`}
      >
        <span className={`absolute left-0 top-0.5 h-4 w-4 rounded-full bg-white shadow transition-transform ${checked ? 'translate-x-4' : 'translate-x-0.5'}`} />
      </button>
    </label>
  )
}

export function Modal({ open, onClose, title, children, wide }: { open: boolean; onClose: () => void; title: string; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    if (!open) return
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  }, [open, onClose])
  if (!open) return null
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-zinc-900/30 p-4 pt-[8vh]" onMouseDown={onClose}>
      <div
        role="dialog"
        aria-label={title}
        className={`w-full ${wide ? 'max-w-4xl' : 'max-w-md'} max-h-[84vh] overflow-hidden rounded-lg border border-zinc-200 bg-white shadow-xl flex flex-col`}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-zinc-100 px-4 py-2.5">
          <h2 className="font-semibold">{title}</h2>
          <button className="text-zinc-400 hover:text-zinc-700 text-lg leading-none" onClick={onClose} aria-label="Close">×</button>
        </div>
        <div className="overflow-auto">{children}</div>
      </div>
    </div>
  )
}

export function Section({ title, description, children, right }: { title: string; description?: string; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="rounded-lg border border-zinc-200 bg-white">
      <header className="flex items-start justify-between gap-4 border-b border-zinc-100 px-4 py-3">
        <div>
          <h3 className="font-semibold text-zinc-900">{title}</h3>
          {description && <p className="text-xs text-zinc-500 mt-0.5">{description}</p>}
        </div>
        {right}
      </header>
      <div className="px-4 py-2">{children}</div>
    </section>
  )
}

export const inputCls = 'h-8 rounded-md border border-zinc-200 bg-white px-2.5 text-[13px] outline-none focus:border-zinc-400 focus:ring-2 focus:ring-zinc-100 placeholder:text-zinc-400'

export function DeleteConfirm({ count, onCancel, onConfirm }: { count: number; onCancel: () => void; onConfirm: (phrase: string) => void }) {
  const [phrase, setPhrase] = useState('')
  return (
    <Modal open onClose={onCancel} title="Permanently delete chats">
      <div className="space-y-3 p-4">
        <p>
          Delete <b>{count}</b> chat{count === 1 ? '' : 's'} from your WhatsApp (this account only, like "Delete chat" on the phone). Messages are <b>not</b> deleted for
          anyone else. This cannot be undone. Chats with important messages or protected senders are skipped automatically.
        </p>
        <input autoFocus className={`${inputCls} w-full`} placeholder='Type DELETE to confirm' value={phrase} onChange={(e) => setPhrase(e.target.value)} />
        <div className="flex justify-end gap-2">
          <Button onClick={onCancel}>Cancel</Button>
          <Button variant="danger" disabled={phrase !== 'DELETE'} onClick={() => onConfirm(phrase)}>Delete permanently</Button>
        </div>
      </div>
    </Modal>
  )
}
