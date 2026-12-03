import { EventEmitter } from 'node:events'
import type { BlockList } from 'node:net'
import type { NetworkInterfaceInfo } from 'node:os'
import { expect, it, vi } from 'vitest'
import { projectHttpServer } from '../src/app/http.ts'
import { projectPreviewOptions, watchProjectPreview } from '../src/app/project-preview.ts'
import type { Store } from '../src/app/store.ts'

vi.mock('../src/app/http.ts', () => ({ projectHttpServer: vi.fn() }))

function ipv4(address: string, prefix = 24): NetworkInterfaceInfo {
  return { address, cidr: `${address}/${prefix}`, netmask: '', family: 'IPv4', mac: '', internal: false }
}

it('moves the project listener when an approved interface gets a new IPv4 address or subnet', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const servers: (EventEmitter & { closeAllConnections: ReturnType<typeof vi.fn> })[] = []
  const scopes: (BlockList | undefined)[] = []
  const addresses: string[] = []
  let failNextBind = false
  vi.mocked(projectHttpServer).mockImplementation((_store, _port, address, access) => {
    const server = Object.assign(new EventEmitter(), {
      listen: (_port: number, _host: string, ready: () => void) => {
        if (failNextBind) {
          failNextBind = false
          server.emit('error', new Error('address not yet available'))
        } else ready()
      },
      close: (done: () => void) => done(),
      closeAllConnections: vi.fn(),
    })
    addresses.push(address)
    scopes.push(access?.previewNetwork)
    servers.push(server)
    return server as unknown as ReturnType<typeof projectHttpServer>
  })
  let wifi = [ipv4('192.168.1.10')]
  const log = vi.fn()
  const options = projectPreviewOptions({ SUPERAGENT_PROJECT_PREVIEW_INTERFACES: 'en1,en0', SUPERAGENT_PROJECT_PREVIEW_LAN: '1' })!
  const stop = watchProjectPreview({} as Store, 3090, options, log,
    () => ({ en1: wifi, utun3: [ipv4('10.0.0.5')] }))
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(addresses).toEqual(['192.168.1.10'])
    expect(scopes[0]?.check('192.168.1.20')).toBe(true)
    expect(scopes[0]?.check('192.168.2.20')).toBe(false)

    wifi = []
    await vi.advanceTimersByTimeAsync(2000)
    expect(servers[0]?.closeAllConnections).toHaveBeenCalledOnce()
    expect(addresses).toHaveLength(1)

    wifi = [ipv4('192.168.2.10')]
    failNextBind = true
    await vi.advanceTimersByTimeAsync(2000)
    expect(log).toHaveBeenLastCalledWith('project_preview_unavailable')
    await vi.advanceTimersByTimeAsync(2000)
    expect(log).toHaveBeenLastCalledWith('project_preview_ready')
    expect(scopes[2]?.check('192.168.2.200')).toBe(true)

    wifi = [ipv4('192.168.2.10', 25)]
    await vi.advanceTimersByTimeAsync(2000)
    expect(addresses).toEqual(['192.168.1.10', '192.168.2.10', '192.168.2.10', '192.168.2.10'])
    expect(servers[2]?.closeAllConnections).toHaveBeenCalledOnce()
    expect(scopes[3]?.check('192.168.2.200')).toBe(false)
  } finally {
    await stop()
    vi.useRealTimers()
  }
  expect(servers[3]?.closeAllConnections).toHaveBeenCalledOnce()
})
