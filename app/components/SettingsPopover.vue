<template>
  <UPopover :content="{ align: 'end' }">
    <UButton
      icon="i-lucide-settings"
      color="neutral"
      variant="ghost"
      aria-label="Settings"
    />

    <template #content>
      <div class="w-80 space-y-4 p-4">
        <p class="font-semibold text-highlighted">
          Settings
        </p>
        <UFormField label="Model server">
          <USelect
            v-model="settings.serverKind"
            :items="SERVER_KINDS"
            icon="i-lucide-cpu"
            class="w-full"
            data-testid="server-kind"
          />
        </UFormField>

        <template v-if="usesOpenAi">
          <UFormField
            label="API address"
            help="The base URL, usually ending in /v1. Servers on other computers must accept requests from other apps (CORS)."
            :error="blocked"
          >
            <UInput
              v-model.trim="settings.openAiUrl"
              placeholder="https://api.openai.com/v1"
              icon="i-lucide-globe"
              class="w-full"
              data-testid="openai-url"
            />
          </UFormField>
          <UFormField
            label="API key"
            :help="apiKeyHelp"
          >
            <UInput
              :model-value="apiKey"
              :type="showKey ? 'text' : 'password'"
              :disabled="!vault.isOpen || !openAiUrl"
              placeholder="Not needed by most local servers"
              icon="i-lucide-key-round"
              autocomplete="off"
              :ui="{ trailing: 'pe-1' }"
              class="w-full"
              data-testid="api-key"
              @update:model-value="key => vault.setApiKey(openAiUrl, String(key ?? '').trim())"
            >
              <template #trailing>
                <UButton
                  :icon="showKey ? 'i-lucide-eye-off' : 'i-lucide-eye'"
                  :aria-label="showKey ? 'Hide the API key' : 'Show the API key'"
                  :aria-pressed="showKey"
                  color="neutral"
                  variant="link"
                  size="sm"
                  :disabled="!vault.isOpen || !openAiUrl"
                  @click="showKey = !showKey"
                />
              </template>
            </UInput>
          </UFormField>
        </template>

        <UFormField
          v-if="!usesOpenAi"
          label="LM Studio server"
          help="Enable the local server in LM Studio (with CORS). The HTTP address it shows works too. Leave empty for the default address."
          :error="blocked"
        >
          <UInput
            v-model.trim="settings.lmStudioUrl"
            :placeholder="DEFAULT_LMSTUDIO_URL"
            icon="i-lucide-server"
            class="w-full"
          />
        </UFormField>

        <USwitch
          :model-value="allowRemote"
          label="Allow remote servers"
          :description="allowRemote
            ? 'Servers on other computers can be used.'
            : 'Only servers on this computer (localhost) can be reached; the window blocks everything else. Turning this on reloads the window.'"
          data-testid="allow-remote"
          @update:model-value="allow => settings.setAllowRemote(allow)"
        />
      </div>
    </template>
  </UPopover>
</template>

<script setup lang="ts">
import { DEFAULT_LMSTUDIO_URL, type ServerKind } from '~/services/llm'
import { normaliseOpenAiUrl } from '~/services/openai'

const SERVER_KINDS: { label: string, value: ServerKind }[] = [
  { label: 'LM Studio', value: 'lmstudio' },
  { label: 'OpenAI-compatible API', value: 'openai' }
]

const settings = useSettingsStore()
const vault = useVaultStore()

const showKey = ref(false)
const usesOpenAi = computed(() => settings.usesOpenAi)
const allowRemote = computed(() => settings.allowRemote)
const blocked = computed(() => settings.remoteBlocked ? 'Not on this computer. Turn on "Allow remote servers" to use it.' : undefined)
const openAiUrl = computed(() => normaliseOpenAiUrl(settings.openAiUrl))
const apiKey = computed(() => vault.apiKeys[openAiUrl.value] ?? '')

const apiKeyHelp = computed(() => {
  if (!vault.isOpen) return 'Open a workspace to keep an API key in it.'
  if (!openAiUrl.value) return 'Enter the API address first.'
  return 'Kept encrypted in this workspace, and only sent to this address.'
})
</script>
