import { getBinaryNodeChild, proto, USyncQuery, USyncUser, type BinaryNode, type WASocket } from 'baileys'

type USyncQueryProtocol = USyncQuery['protocols'][number]

/** Read the verified business name out of a USync <business> node. */
export function parseBusinessNode(node: BinaryNode): string | null {
  const content = getBinaryNodeChild(node, 'verified_name')?.content
  if (!(content instanceof Uint8Array)) return null
  try {
    const cert = proto.VerifiedNameCertificate.decode(content)
    if (!cert.details) return null
    return proto.VerifiedNameCertificate.Details.decode(cert.details).verifiedName || null
  } catch {
    return null
  }
}

const businessProtocol: USyncQueryProtocol = {
  name: 'business',
  getQueryElement: () => ({ tag: 'business', attrs: {}, content: [{ tag: 'verified_name', attrs: {} }] }),
  getUserElement: () => null,
  parser: parseBusinessNode,
}

/**
 * Look up verified business names for the given JIDs. Read-only contact query to WhatsApp,
 * the same one WhatsApp Web uses. The other side is not notified and nothing is sent to them.
 */
export async function fetchBusinessNames(sock: Pick<WASocket, 'executeUSyncQuery'>, jids: string[]): Promise<Map<string, string>> {
  const query = new USyncQuery().withContext('background').withMode('query')
  query.protocols.push(businessProtocol)
  for (const jid of jids) query.withUser(new USyncUser().withId(jid))
  const res = await sock.executeUSyncQuery(query)
  if (!res) throw new Error('Business name lookup was rejected')
  const out = new Map<string, string>()
  for (const r of res.list) if (typeof r.business === 'string') out.set(r.id, r.business)
  return out
}
