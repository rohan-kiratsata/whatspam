import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { NextFunction, Request, Response } from 'express'

const COOKIE = 'whatspam_session'
const TTL_MS = 30 * 24 * 3600 * 1000

/** Stateless signed session cookies; secret persisted in the data dir unless SESSION_SECRET is set. */
export class DashboardAuth {
  private secret: Buffer
  private failures = new Map<string, { n: number; until: number }>()

  constructor(private password: string, dataDir: string, secret?: string) {
    if (secret) this.secret = Buffer.from(secret)
    else {
      const file = path.join(dataDir, 'session-secret')
      if (!fs.existsSync(file)) {
        fs.mkdirSync(dataDir, { recursive: true })
        fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600 })
      }
      this.secret = Buffer.from(fs.readFileSync(file, 'utf8').trim())
    }
  }

  private sign(payload: string) {
    // Bind sessions to the password so changing it invalidates existing sessions.
    return crypto.createHmac('sha256', this.secret).update(payload).update(this.password).digest('base64url')
  }

  checkPassword(input: unknown): boolean {
    if (typeof input !== 'string') return false
    const a = crypto.createHash('sha256').update(input).digest()
    const b = crypto.createHash('sha256').update(this.password).digest()
    return crypto.timingSafeEqual(a, b)
  }

  issue(res: Response, secure: boolean) {
    const exp = Date.now() + TTL_MS
    const token = `${exp}.${this.sign(String(exp))}`
    res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'strict', secure, maxAge: TTL_MS, path: '/' })
  }

  clear(res: Response) {
    res.clearCookie(COOKIE, { path: '/' })
  }

  valid(req: Request): boolean {
    const raw = req.headers.cookie ?? ''
    const m = raw.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${COOKIE}=`))
    if (!m) return false
    const token = decodeURIComponent(m.slice(COOKIE.length + 1))
    const [exp, sig] = token.split('.')
    if (!exp || !sig || Number(exp) < Date.now()) return false
    const expected = this.sign(exp)
    return expected.length === sig.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig))
  }

  /** Simple brute-force throttle per client IP. */
  throttled(ip: string): boolean {
    const f = this.failures.get(ip)
    return !!f && f.until > Date.now()
  }

  recordFailure(ip: string) {
    const f = this.failures.get(ip) ?? { n: 0, until: 0 }
    f.n++
    if (f.n >= 5) f.until = Date.now() + Math.min(15 * 60_000, 30_000 * 2 ** (f.n - 5))
    this.failures.set(ip, f)
  }

  recordSuccess(ip: string) {
    this.failures.delete(ip)
  }

  middleware() {
    return (req: Request, res: Response, next: NextFunction) => {
      if (this.valid(req)) return next()
      res.status(401).json({ error: 'Unauthorized' })
    }
  }
}
