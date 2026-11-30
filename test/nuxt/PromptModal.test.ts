import { enableAutoUnmount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import PromptModal from '~/components/PromptModal.vue'
import { mountInApp } from './mount'

enableAutoUnmount(afterEach)

describe('prompt modal', () => {
  it('shows a long question in its own scrolling box above the answer', async () => {
    const question = Array.from({ length: 200 }, (_, i) => `Line ${i + 1}`).join('\n')
    await mountInApp(PromptModal, { title: 'Ask', description: question, open: true })

    const box = document.querySelector('[data-testid=prompt-description]')!
    expect(box.textContent).toContain('Line 200')
    expect(box.className).toContain('overflow-y-auto')
    expect(document.querySelector('[data-testid=prompt-answer]')).not.toBeNull()
  })

  it('shows the question’s Markdown formatted', async () => {
    await mountInApp(PromptModal, { title: 'Ask', description: 'Pick **one**:\n\n- tea\n- coffee', open: true })

    const box = document.querySelector('[data-testid=prompt-description]')!
    expect(box.querySelector('strong')?.textContent).toBe('one')
    expect(box.querySelectorAll('li')).toHaveLength(2)
  })

  it('keeps the question’s line breaks', async () => {
    await mountInApp(PromptModal, { title: 'Ask', description: 'First line\nSecond line', open: true })

    expect(document.querySelector('[data-testid=prompt-description] br')).not.toBeNull()
  })
})
