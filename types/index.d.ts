export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type Thinking = Effort | 'off' | 'on'
export type Mode = 'full' | 'subagent'

export type Preferences = {
  enabled: boolean
  mode: Mode
  model: string
  fullEffort?: Thinking
  subagentEffort?: Thinking
}

export type SavedPreferences = Omit<Preferences, 'model'> & { model: string | null }
// Only a resumed chat without a saved provider can be undecided.
export type ChatPreferences = Omit<SavedPreferences, 'enabled'> & { enabled: boolean | null }

export type OllamaModel = {
  name: string
  isCloud: boolean
  vision?: boolean
  contextLength: number
  maximumContext?: number
  parameterContext?: number
  efforts: Thinking[]
  defaultEffort?: Thinking
}

export type ModelWindow = { model?: string; endpoint?: string; maximum?: number; detected?: number; defaultContext?: number; effective?: number; override?: number }

export type OpenMenu = { key: string; query?: string } | null

export type WorkerRoute = { agentId: string; turnId: string; model: string; endpoint: string }

export type ViewState = {
  owner?: string
  preferences: ChatPreferences
  models: OllamaModel[]
  connectionIssue?: string
  routingWarning?: { turnId: string; model: string; worker: boolean }
  ollamaThread?: boolean
  workers?: WorkerRoute[]
  endpoint: string
  settingsOpen: boolean
  openMenu?: OpenMenu
  modelWindow?: ModelWindow
  notice: string
}

// The native mod contract is self-contained: no imports from runtime modules.
declare module 'claude-code' {
  interface PluginState {
    'ollama': {
      view: Shaped<ViewState>
      windowOwner: Shaped<{ previous?: string; written?: string }>
    }
  }
}
