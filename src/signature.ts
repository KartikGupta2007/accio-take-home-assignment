import { createHmac, timingSafeEqual } from 'node:crypto'

const TOLERANCE_S = 300

const hmac = (secret: string, t: string, rawBody: string | Buffer) =>
  createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest()

export const sign = (secret: string, rawBody: string | Buffer, t = Math.floor(Date.now() / 1000)) =>
  `t=${t},v1=${hmac(secret, String(t), rawBody).toString('hex')}`

/** Returns why the signature is bad, or null when it is good. */
export function signatureProblem(secret: string, rawBody: Buffer, header: unknown): string | null {
  const match = typeof header === 'string' && /^t=(\d{1,12}),\s*v1=([0-9a-f]{64})$/i.exec(header.trim())
  if (!match) return 'X-Signature is missing or malformed'
  const [, t = '', v1 = ''] = match
  if (!timingSafeEqual(hmac(secret, t, rawBody), Buffer.from(v1, 'hex'))) return 'Signature does not match'
  if (Math.abs(Date.now() / 1000 - Number(t)) > TOLERANCE_S) return 'Signature timestamp is outside the 5 minute window'
  return null
}
