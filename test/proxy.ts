import { connect, createServer, type Socket } from 'node:net'

/** A TCP proxy in front of a real server, so that a test can take the server away without stopping it. */
export async function proxyTo(target: URL) {
  const links = new Set<{ client: Socket; upstream: Socket; silent: boolean }>()
  const server = createServer((client) => {
    const upstream = connect(Number(target.port), target.hostname)
    const link = { client, upstream, silent: false }
    links.add(link)
    client.on('data', (d) => {
      if (!link.silent) upstream.write(d)
    })
    upstream.on('data', (d) => {
      if (!link.silent) client.write(d)
    })
    for (const [one, other] of [[client, upstream], [upstream, client]] as const) {
      one.on('error', () => {})
      one.on('close', () => {
        links.delete(link)
        other.destroy()
      })
    }
  })
  const listen = (port: number) => new Promise<void>((done) => server.listen(port, '127.0.0.1', done))
  await listen(0)
  const { port } = server.address() as { port: number }
  const cut = () => links.forEach((l) => (l.client.destroy(), l.upstream.destroy()))
  return {
    port,
    cut,
    /** Every connection breaks and new ones are refused, as when the server is stopped. */
    down: () => new Promise<void>((done) => (server.close(() => done()), cut())),
    up: () => listen(port),
    /** The host behind today's connections vanished without a FIN. New connections work. */
    vanish: () => links.forEach((l) => (l.silent = true)),
  }
}

/** The same database behind another address. */
export function through(target: URL, port: number, path: string, host = '127.0.0.1') {
  const url = new URL(target)
  Object.assign(url, { hostname: host, port: String(port), pathname: path })
  return url.href
}

/** The status of a GET, or 'no answer' after `ms`. */
export const get = (url: string, token: string, ms: number) =>
  fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(ms) }).then(
    async (r) => (await r.text(), r.status),
    () => 'no answer' as const,
  )
