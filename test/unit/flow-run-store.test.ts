import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FLOW_TEMPLATES } from '~/lib/flow/templates'
import type { GenerateRequest } from '~/services/llm'
import { RUN_HISTORY_LIMIT, useFlowRunStore } from '~/stores/flowRun'
import { useVaultStore } from '~/stores/vault'
import { useWorkspaceStore } from '~/stores/workspace'
import { createFakeServices } from './fakes'

function setup() {
  const services = createFakeServices()
  const workspace = useWorkspaceStore()
  const flowRun = useFlowRunStore()
  return { ...services, workspace, flowRun }
}

const template = (id: string) => FLOW_TEMPLATES.find(t => t.id === id)!

describe('flow run store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('runs the flow from Start and keeps the steps, conversation and output', async () => {
    const { llm, workspace, flowRun } = setup()
    const session = workspace.addSession(template('conversation'))
    const start = session.flow.nodes.find(n => n.kind === 'start')!
    workspace.updateNode(session.id, start.id, { input: 'Hello there' })
    llm.generate.mockImplementation(async ({ onText }: GenerateRequest) => {
      onText('General ')
      onText('Kenobi')
      return { stopReason: 'eosFound' }
    })

    expect(await flowRun.run(session.id)).toMatchObject({ status: 'done' })

    const run = flowRun.runs[session.id]!
    expect(run).toMatchObject({ status: 'done', input: 'Hello there', output: 'General Kenobi' })
    expect(llm.generate).toHaveBeenCalledWith(expect.objectContaining({ messages: [{ role: 'user', content: 'Hello there' }] }))
    expect(run.steps.map(s => [s.kind, s.status])).toEqual([['start', 'done'], ['segment', 'done'], ['end', 'done']])
    expect(run.steps[1]!.text).toBe('General Kenobi')
    expect(run.state.transcript.map(m => m.content)).toEqual(['Hello there', 'General Kenobi'])
    expect(flowRun.nodeStates(session.id).get(run.steps[1]!.nodeId)).toMatchObject({ status: 'done', visits: 1 })
  })

  it('shows a session’s latest saved run again after the workspace is reopened', async () => {
    const { llm, vault, files, workspace, flowRun, answerPasswords } = setup()
    files.nextSave = 'C:/w.aivault'
    answerPasswords('a long password')
    const store = useVaultStore()
    await store.create()
    const session = workspace.addSession(template('conversation'))
    workspace.updateNode(session.id, session.flow.nodes.find(n => n.kind === 'start')!.id, { input: 'Hello' })
    llm.generate.mockImplementation(async ({ onText }: GenerateRequest) => {
      onText('Saved reply')
      return { stopReason: 'eosFound' }
    })
    await flowRun.run(session.id)
    await vi.waitFor(() => expect(vault.vaults.get('C:/w.aivault')!.runs.size).toBe(1))

    await store.close()
    expect(flowRun.displayed(session.id)).toBeUndefined()
    files.nextOpen = 'C:/w.aivault'
    answerPasswords('a long password')
    await store.open()

    await vi.waitFor(() => expect(flowRun.displayed(session.id)).toMatchObject({ status: 'done', output: 'Saved reply' }))
    expect(flowRun.nodeStates(session.id).size).toBe(3)
    expect(llm.generate).toHaveBeenCalledTimes(1)
  })

  it('applies edits made while it runs to the steps it hasn’t reached', async () => {
    const { llm, workspace, flowRun } = setup()
    const session = workspace.addSession(template('conversation'))
    const end = session.flow.nodes.find(n => n.kind === 'end')!
    workspace.updateNode(session.id, session.flow.nodes.find(n => n.kind === 'start')!.id, { input: 'Hello there' })
    let reply!: () => void
    llm.generate.mockImplementation(({ onText }: GenerateRequest) => new Promise((resolve) => {
      reply = () => {
        onText('General Kenobi')
        resolve({ stopReason: 'eosFound' })
      }
    }))

    const running = flowRun.run(session.id)
    await vi.waitFor(() => expect(llm.generate).toHaveBeenCalled())
    workspace.updateNode(session.id, end.id, { output: '{{last}}!' })
    reply()

    expect(await running).toMatchObject({ status: 'done', output: 'General Kenobi!' })
  })

  it('keeps every run in the workspace, to look back at later', async () => {
    const services = setup()
    const { llm, vault, files, workspace, flowRun, answerPasswords } = services
    files.nextSave = 'C:/w.aivault'
    answerPasswords('a long password')
    await useVaultStore().create()
    const session = workspace.addSession(template('conversation'))
    const start = session.flow.nodes.find(n => n.kind === 'start')!
    workspace.updateNode(session.id, start.id, { input: 'First' })
    llm.generate.mockImplementation(async ({ onText, messages }: GenerateRequest) => {
      onText(`Reply to ${messages.at(-1)!.content}`)
      return { stopReason: 'eosFound' }
    })

    await flowRun.run(session.id)
    const first = flowRun.runs[session.id]!.id
    workspace.updateNode(session.id, start.id, { input: 'Second' })
    await flowRun.run(session.id)
    await vi.waitFor(() => expect(vault.vaults.get('C:/w.aivault')!.runs.size).toBe(2))

    const history = await flowRun.loadHistory(session.id)
    expect(history.map(item => [item.input, item.output, item.status])).toEqual([['Second', 'Reply to Second', 'done'], ['First', 'Reply to First', 'done']])

    await flowRun.showRun(session.id, first)
    expect(flowRun.displayed(session.id)).toMatchObject({ id: first, output: 'Reply to First' })
    expect(flowRun.nodeStates(session.id).size).toBe(3)

    await flowRun.deleteRun(session.id, first)
    expect(flowRun.displayed(session.id)!.output).toBe('Reply to Second')
    await vi.waitFor(() => expect(vault.vaults.get('C:/w.aivault')!.runs.size).toBe(1))
    expect(RUN_HISTORY_LIMIT).toBeGreaterThan(1)
  })

  it('refuses to run a flow with errors, saying what is wrong', async () => {
    const { llm, dialogs, workspace, flowRun } = setup()
    const session = workspace.activeSession
    const segment = session.flow.nodes.find(n => n.kind === 'segment')!
    workspace.updateNode(session.id, segment.id, { schema: '{ broken' })

    expect(await flowRun.run(session.id)).toBeNull()

    expect(llm.generate).not.toHaveBeenCalled()
    expect(dialogs.notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'Fix 1 problem before running', color: 'error' }))
  })

  it('asks the user through the dialog and saves memory written during the run', async () => {
    const { llm, dialogs, workspace, flowRun } = setup()
    const session = workspace.addSession(template('chat'))
    const answers = ['I live in Leeds', 'bye']
    dialogs.prompt.mockImplementation(async () => answers.shift() ?? null)
    llm.generate.mockImplementation(async ({ messages, onText }: GenerateRequest) => {
      onText(messages.at(-1)!.content.includes('one short fact') ? 'Lives in Leeds.' : 'Nice!')
      return { stopReason: 'eosFound' }
    })

    await flowRun.run(session.id)

    expect(dialogs.prompt).toHaveBeenCalledTimes(2)
    expect(dialogs.prompt).toHaveBeenCalledWith(expect.objectContaining({ title: 'You', submitLabel: 'Continue' }))
    expect(flowRun.runs[session.id]!.status).toBe('done')
    const facts = workspace.findSession(session.id)!.flow.nodes.find(n => n.key === 'facts')!
    expect(facts.kind === 'memory' && facts.entries).toEqual(['Lives in Leeds.'])
  })

  it('stops a running flow', async () => {
    const { llm, workspace, flowRun } = setup()
    const session = workspace.activeSession
    llm.generate.mockImplementation(({ signal }: GenerateRequest) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
    }))

    const running = flowRun.run(session.id)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(flowRun.isRunning(session.id)).toBe(true)
    flowRun.toggle(session.id)
    await running

    expect(flowRun.runs[session.id]!.status).toBe('stopped')
  })

  it('stops the run of an archived session, and shows it again when the session is opened', async () => {
    const { llm, workspace, flowRun } = setup()
    const session = workspace.activeSession
    llm.generate.mockImplementation(({ signal }: GenerateRequest) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
    }))

    const running = flowRun.run(session.id)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(flowRun.isRunning(session.id)).toBe(true)
    workspace.archiveSession(session.id)
    await running

    expect(flowRun.runs[session.id]!.status).toBe('stopped')
    workspace.unarchiveSession(session.id)
    expect(flowRun.displayed(session.id)!.status).toBe('stopped')
  })

  it('closes an open question when the run is stopped', async () => {
    const { dialogs, workspace, flowRun } = setup()
    const session = workspace.addSession(template('chat'))
    dialogs.prompt.mockImplementation(({ signal }) => new Promise((resolve) => {
      signal!.addEventListener('abort', () => resolve(null))
    }))

    const running = flowRun.run(session.id)
    await vi.waitFor(() => expect(flowRun.runs[session.id]!.waitingNodeId).not.toBeNull())
    flowRun.stop(session.id)
    await running

    expect(flowRun.runs[session.id]).toMatchObject({ status: 'stopped', waitingNodeId: null })
  })

  it('shows a node as running while any of its parallel branches is', async () => {
    const { llm, workspace, flowRun } = setup()
    const session = workspace.addSession(template('map'))
    const release: (() => void)[] = []
    llm.generate.mockImplementation(({ onText, messages }: GenerateRequest) => new Promise((resolve) => {
      release.push(() => {
        onText(`Summary of ${messages.at(-1)!.content.length} characters`)
        resolve({ stopReason: 'eosFound' })
      })
    }))
    const summarise = session.flow.nodes.find(n => n.key === 'summarise')!

    const running = flowRun.run(session.id)
    await vi.waitFor(() => expect(release).toHaveLength(3))
    release[2]!()
    await vi.waitFor(() => expect(flowRun.runs[session.id]!.steps.filter(s => s.status === 'done' && s.nodeId === summarise.id)).toHaveLength(1))
    expect(flowRun.nodeStates(session.id).get(summarise.id)).toMatchObject({ status: 'running', visits: 3 })

    release[0]!()
    release[1]!()
    await vi.waitFor(() => expect(release).toHaveLength(4))
    release[3]!()
    await running
    expect(flowRun.runs[session.id]!.status).toBe('done')
    expect(flowRun.nodeStates(session.id).get(summarise.id)).toMatchObject({ status: 'done', visits: 3 })
  })

  it('works on a copy, so editing the flow mid-run changes nothing in it', async () => {
    const { llm, workspace, flowRun } = setup()
    const session = workspace.activeSession
    const segment = session.flow.nodes.find(n => n.kind === 'segment')!
    llm.generate.mockImplementation(async ({ messages }: GenerateRequest) => {
      workspace.removeNodes(session.id, [segment.id])
      expect(messages.at(-1)!.content).toBe('Who are you, and what can you do?')
      return { stopReason: 'eosFound' }
    })

    await flowRun.run(session.id)

    expect(flowRun.runs[session.id]!.status).toBe('done')
  })

  it('reuses embeddings between runs', async () => {
    const { llm, workspace, flowRun } = setup()
    const session = workspace.addSession(template('rag'))
    const knowledge = session.flow.nodes.find(n => n.kind === 'knowledge')!
    workspace.updateNode(session.id, knowledge.id, { search: 'semantic', embeddingModel: 'embedder' })
    llm.generate.mockImplementation(async ({ jsonSchema, onText }: GenerateRequest) => {
      onText(jsonSchema ? '{"query":"password"}' : 'Answer')
      return { stopReason: 'eosFound' }
    })

    await flowRun.run(session.id)
    await flowRun.run(session.id)

    expect(flowRun.runs[session.id]!.status).toBe('done')
    expect(llm.embed).toHaveBeenCalledTimes(1)
  })
})
