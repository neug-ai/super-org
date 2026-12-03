import type { Server } from 'node:http'
import { BlockList } from 'node:net'
import { networkInterfaces } from 'node:os'
import { projectHttpServer } from './http.ts'
import type { Store } from './store.ts'

export function projectPreviewOptions(env: NodeJS.ProcessEnv) {
  const interfaces = env.SUPERAGENT_PROJECT_PREVIEW_INTERFACES?.trim()
  if (!interfaces) return
  if (env.SUPERAGENT_PROJECT_PREVIEW_IP?.trim())
    throw new Error('Set only one of SUPERAGENT_PROJECT_PREVIEW_INTERFACES and SUPERAGENT_PROJECT_PREVIEW_IP')
  const names = [...new Set(interfaces.split(',').map(name => name.trim()))]
  if (names.some(name => !/^[\w.-]+$/.test(name)))
    throw new Error('Set SUPERAGENT_PROJECT_PREVIEW_INTERFACES to comma-separated network interface names')
  const lan = env.SUPERAGENT_PROJECT_PREVIEW_LAN?.trim()
  if (lan && lan !== '0' && lan !== '1') throw new Error('Set SUPERAGENT_PROJECT_PREVIEW_LAN to 0 or 1')
  return { names, lan: lan === '1' }
}

type PreviewOptions = NonNullable<ReturnType<typeof projectPreviewOptions>>

function previewAddresses({ names, lan }: PreviewOptions, interfaces: ReturnType<typeof networkInterfaces>) {
  const addresses = new Map<string, number | undefined>()
  for (const name of names) {
    if (!Object.hasOwn(interfaces, name)) continue
    for (const info of interfaces[name] ?? []) {
      if (info.family !== 'IPv4' || info.internal || info.address === '0.0.0.0' || addresses.has(info.address)) continue
      const prefix = Number(info.cidr?.split('/')[1])
      if (lan && (!Number.isInteger(prefix) || prefix < 1 || prefix > 32)) continue
      addresses.set(info.address, lan ? prefix : undefined)
    }
  }
  return addresses
}

async function closeListener(server: Server) {
  await new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  })
}

/** Follow the selected interfaces without exposing the full loopback management server. */
export function watchProjectPreview(store: Store, port: number, options: PreviewOptions, log: (event: string) => void,
  readInterfaces = networkInterfaces) {
  const listeners = new Map<string, { server: Server; prefix: number | undefined }>()
  const failed = new Set<string>()
  async function reconcile() {
    const addresses = previewAddresses(options, readInterfaces())
    await Promise.all([...listeners].map(async ([address, { server, prefix }]) => {
      if (addresses.has(address) && addresses.get(address) === prefix) return
      listeners.delete(address)
      await closeListener(server)
    }))
    for (const address of failed) if (!addresses.has(address)) failed.delete(address)
    for (const [address, prefix] of addresses) {
      if (listeners.has(address)) continue
      let previewNetwork: BlockList | undefined
      if (prefix !== undefined) {
        previewNetwork = new BlockList()
        previewNetwork.addSubnet(address, prefix)
      }
      const server = projectHttpServer(store, port, address, { previewNetwork })
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.listen(port, address, () => { server.off('error', reject); resolve() })
        })
        listeners.set(address, { server, prefix })
        failed.delete(address)
        log('project_preview_ready')
      } catch {
        if (!failed.has(address)) log('project_preview_unavailable')
        failed.add(address)
      }
    }
  }

  let pending: Promise<void> | undefined
  const refresh = () => {
    pending ??= reconcile().catch(() => log('project_preview_unavailable')).finally(() => { pending = undefined })
  }
  refresh()
  const timer = setInterval(refresh, 2000).unref()
  return async () => {
    clearInterval(timer)
    await pending
    await Promise.all([...listeners.values()].map(({ server }) => closeListener(server)))
  }
}
