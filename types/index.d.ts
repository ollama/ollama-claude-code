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

export type OllamaModel = {
  name: string
  isCloud: boolean
  contextLength: number
  maximumContext?: number
  parameterContext?: number
  efforts: Thinking[]
  defaultEffort?: Thinking
  isDecision: boolean
}

export type ModelWindow = { model?: string; endpoint?: string; maximum?: number; detected?: number; defaultContext?: number; effective?: number; override?: number; source: 'cloud' | 'running' | 'parameters' | 'manual' | 'unknown' }

export type OpenMenu = { key: string; query?: string } | null

export type ViewState = {
  owner?: string
  preferences: Preferences
  models: OllamaModel[]
  connected: boolean
  connectionIssue?: string
  routingWarning?: { turnId: string; model: string; worker: boolean }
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
