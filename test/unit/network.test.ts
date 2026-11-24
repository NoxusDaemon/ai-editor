import { describe, expect, it } from 'vitest'
import { isLocalAddress, isLocalHttp, localOnlyPolicy } from '~/lib/network'

describe('local addresses', () => {
  it('counts this computer as local, and nothing else', () => {
    for (const url of ['http://localhost:1234/v1', 'ws://127.0.0.1:1234', 'http://LOCALHOST', 'https://ollama.localhost/v1']) {
      expect(isLocalAddress(url), url).toBe(true)
    }
    for (const url of ['https://api.openai.com/v1', 'http://192.168.1.5:8000/v1', 'ws://127.0.0.2:1234', 'http://localhost.example.com', 'localhost:1234', '']) {
      expect(isLocalAddress(url), url).toBe(false)
    }
  })

  it('has the app send plain HTTP to this computer itself', () => {
    for (const url of ['http://127.0.0.1:8080/v1', 'HTTP://LocalHost:1234/v1', 'http://ollama.localhost/v1']) {
      expect(isLocalHttp(url), url).toBe(true)
    }
    for (const url of ['https://localhost:8443/v1', 'ws://127.0.0.1:1234', 'http://192.168.1.5:8000/v1', 'http://127.0.0.2/v1', 'nonsense']) {
      expect(isLocalHttp(url), url).toBe(false)
    }
  })

  it('lets the window connect only to the app and this computer, whatever the scheme', () => {
    const sources = localOnlyPolicy().split(' ')
    expect(sources[0]).toBe('connect-src')
    expect(sources).toEqual(expect.arrayContaining(['\'self\'', 'ipc:', 'http://localhost:*', 'wss://127.0.0.1:*', 'http://*.localhost:*']))
    expect(sources.filter(source => !source.includes('localhost') && !source.includes('127.0.0.1'))).toEqual(['connect-src', '\'self\'', 'ipc:'])
  })
})
