import { beforeEach, describe, expect, it, vi } from 'vitest'
import { basename, createFileSystem, withExtension } from '~/services/files'

const tauri = vi.hoisted(() => ({
  open: vi.fn(),
  save: vi.fn(),
  readFile: vi.fn(),
  invoke: vi.fn()
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }))
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: tauri.open, save: tauri.save }))
vi.mock('@tauri-apps/plugin-fs', () => ({ readFile: tauri.readFile }))
vi.mock('@tauri-apps/api/webviewWindow', () => ({ getCurrentWebviewWindow: () => ({ listen: vi.fn() }) }))

describe('file helpers', () => {
  it('extracts file names from Windows and POSIX paths', () => {
    expect(basename('C:\\Users\\me\\notes.json')).toBe('notes.json')
    expect(basename('/home/me/notes.aienc')).toBe('notes.aienc')
  })

  it('swaps between workspace extensions', () => {
    expect(withExtension('notes.json', 'encrypted')).toBe('notes.aienc')
    expect(withExtension('notes.AIENC', 'json')).toBe('notes.json')
    expect(withExtension('draft', 'json')).toBe('draft.json')
    expect(withExtension('work.aivault', 'encrypted')).toBe('work.aienc')
  })
})

describe('file system', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns the file the user picks, and reads it', async () => {
    tauri.open.mockResolvedValue('C:\\data\\work.aivault')
    tauri.readFile.mockResolvedValue(new Uint8Array([1, 2]))
    const files = createFileSystem()

    expect(await files.pickFile()).toEqual({ name: 'work.aivault', path: 'C:\\data\\work.aivault' })
    expect(tauri.open).toHaveBeenCalledWith(expect.objectContaining({ multiple: false, directory: false }))
    expect(await files.read('C:\\data\\work.aivault')).toEqual(new Uint8Array([1, 2]))
  })

  it('returns null when a dialog is cancelled', async () => {
    tauri.open.mockResolvedValue(null)
    tauri.save.mockResolvedValue(null)
    const files = createFileSystem()

    expect(await files.pickFile()).toBeNull()
    expect(await files.pickSaveTarget('json', 'x.json')).toBeNull()
    expect(tauri.readFile).not.toHaveBeenCalled()
  })

  it('offers the right file type when saving', async () => {
    tauri.save.mockResolvedValue('/tmp/work.aivault')

    const target = await createFileSystem().pickSaveTarget('vault', 'work.aivault')

    expect(target).toEqual({ name: 'work.aivault', path: '/tmp/work.aivault' })
    expect(tauri.save).toHaveBeenCalledWith({
      defaultPath: 'work.aivault',
      filters: [{ name: 'AI Editor workspace', extensions: ['aivault'] }]
    })
  })

  it('writes exports atomically', async () => {
    const bytes = new Uint8Array([7])

    await createFileSystem().write({ name: 'a b.json', path: 'C:\\my files\\a b.json' }, bytes)

    expect(tauri.invoke).toHaveBeenCalledWith('write_file_atomic', bytes, {
      headers: { path: 'C%3A%5Cmy%20files%5Ca%20b.json' }
    })
  })

  it('can\'t tell where dropped files are outside WebView2', async () => {
    expect(await createFileSystem().droppedPaths([new File(['x'], 'a.aivault')])).toBeNull()
  })
})
