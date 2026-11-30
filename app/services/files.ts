/**
 * File access: native dialogs + the fs plugin, scoped to files picked in a
 * dialog or dropped on the window during this launch. Exports go through the
 * app's atomic `write_file_atomic` command.
 */
import { invoke } from '@tauri-apps/api/core'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { open, save } from '@tauri-apps/plugin-dialog'
import { readFile } from '@tauri-apps/plugin-fs'

/** A workspace database, or a session exported as JSON or encrypted. */
export type DocumentKind = 'vault' | 'json' | 'encrypted'

export interface FileRef {
  readonly name: string
  /** Absolute path. */
  readonly path: string
}

/** A document imported into a knowledge node. */
export interface TextFile {
  name: string
  text: string
}

export interface FileSystem {
  /** Asks the user for a workspace or an exported session. `null` when cancelled. */
  pickFile(): Promise<FileRef | null>
  /** Reads a file picked or dropped during this launch. */
  read(path: string): Promise<Uint8Array>
  /** Asks the user where to save. `null` when cancelled. */
  pickSaveTarget(kind: DocumentKind, suggestedName: string): Promise<FileRef | null>
  /** Replaces the file at `ref.path`. */
  write(ref: FileRef, bytes: Uint8Array): Promise<void>
  /**
   * Where files dropped on the window are, so a workspace can be opened in
   * place. `null` where the webview can't tell (only Windows can).
   */
  droppedPaths(files: File[]): Promise<FileRef[] | null>
  /** Asks the user for text documents and reads them as plain text. Empty when cancelled. */
  pickTextFiles(): Promise<TextFile[]>
}

/** Text formats a knowledge node can import. */
export const TEXT_EXTENSIONS = ['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'xml', 'html', 'htm', 'log', 'yaml', 'yml']
export const MAX_TEXT_FILE_BYTES = 10 * 1024 * 1024

const HTML_ENTITIES: Record<string, string> = { '&nbsp;': ' ', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': '\'', '&amp;': '&' }

/** Decodes a document; HTML is reduced to its visible text. */
export function documentText(name: string, bytes: Uint8Array): string {
  const text = new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '')
  if (!/\.html?$/i.test(name)) return text
  return text
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(?:p|div|li|h[1-6]|tr|section|article)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:nbsp|lt|gt|quot|#39|amp);/g, entity => HTML_ENTITIES[entity]!)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*/g, '\n\n')
    .trim()
}

export const FILE_EXTENSIONS: Record<DocumentKind, string> = { vault: 'aivault', json: 'json', encrypted: 'aienc' }

const FILTER_NAMES: Record<DocumentKind, string> = {
  vault: 'AI Editor workspace',
  json: 'Exported sessions',
  encrypted: 'Encrypted exported sessions'
}

export const basename = (path: string): string => path.split(/[\\/]/).pop() || path

/** `notes.json` → `notes.aienc` and so on; other names just get the extension. */
export function withExtension(name: string, kind: DocumentKind): string {
  const stem = name.replace(/\.(json|aienc|aivault)$/i, '')
  return `${stem}.${FILE_EXTENSIONS[kind]}`
}

/** Sent with dropped files to WebView2, which reports their paths (`src-tauri/src/dropped.rs`). */
const DROP_MESSAGE = 'ai-editor:dropped-files'
const DROP_EVENT = 'dropped-files'
const DROP_TIMEOUT_MS = 2000

interface WebView2 {
  postMessageWithAdditionalObjects?: (message: string, objects: unknown[]) => void
}

const webView2 = (): WebView2 | undefined => (globalThis as { chrome?: { webview?: WebView2 } }).chrome?.webview

/** Asks WebView2 where dropped files are. It answers with an event; anything but Windows can't tell. */
async function droppedPaths(files: File[]): Promise<FileRef[] | null> {
  const webview = webView2()
  if (!webview?.postMessageWithAdditionalObjects || !files.length) return null
  let unlisten: (() => void) | undefined
  try {
    const paths = await new Promise<string[] | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), DROP_TIMEOUT_MS)
      // This window's drops only: a plain `listen` would also hear another window's.
      void getCurrentWebviewWindow().listen<string[]>(DROP_EVENT, (event) => {
        clearTimeout(timer)
        resolve(event.payload)
      }).then((stop) => {
        unlisten = stop
        webview.postMessageWithAdditionalObjects!(DROP_MESSAGE, files)
      })
    })
    return paths?.map(path => ({ name: basename(path), path })) ?? null
  } finally {
    unlisten?.()
  }
}

export function createFileSystem(): FileSystem {
  return {
    async pickFile() {
      const path = await open({
        multiple: false,
        directory: false,
        filters: [
          { name: 'AI Editor workspaces and exports', extensions: Object.values(FILE_EXTENSIONS) },
          { name: 'All files', extensions: ['*'] }
        ]
      })
      return path ? { name: basename(path), path } : null
    },

    read: path => readFile(path),

    async pickSaveTarget(kind, suggestedName) {
      const path = await save({
        defaultPath: suggestedName,
        filters: [{ name: FILTER_NAMES[kind], extensions: [FILE_EXTENSIONS[kind]] }]
      })
      return path ? { name: basename(path), path } : null
    },

    async write(ref, bytes) {
      // Written to a temporary file and renamed over the original, so a crash never leaves half a file.
      await invoke('write_file_atomic', bytes, { headers: { path: encodeURIComponent(ref.path) } })
    },

    droppedPaths,

    async pickTextFiles() {
      const picked = await open({
        multiple: true,
        directory: false,
        filters: [
          { name: 'Text documents', extensions: TEXT_EXTENSIONS },
          { name: 'All files', extensions: ['*'] }
        ]
      })
      if (!picked) return []
      const paths = Array.isArray(picked) ? picked : [picked]
      return Promise.all(paths.map(async (path) => {
        const name = basename(path)
        const bytes = await readFile(path)
        if (bytes.byteLength > MAX_TEXT_FILE_BYTES) throw new Error(`${name} is larger than 10 MB.`)
        return { name, text: documentText(name, bytes) }
      }))
    }
  }
}
