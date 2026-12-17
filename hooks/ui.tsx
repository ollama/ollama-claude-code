import type { EngineInterface, RenderElement, RenderInput } from 'claude-code'
import type { Mode, ModelWindow, OpenMenu, Thinking, ViewState } from '../types'
import type { route } from './settings'
import { chevronSvg } from './icons'
import { pickerMenu } from './menu'
import type { Menu } from './menu'
import { displayName, modelChoices, modelLabel } from './catalog'

const HELD_OFF = 'Claude answered instead of Ollama because your organization hasn’t approved this plugin. Ask an administrator to enable it in managed settings.'

type UIActions = {
  setMode: (mode: Mode | 'never') => Promise<void>
  setModel: (model: string) => Promise<void>
  setEffort: (effort: Thinking | undefined) => Promise<void>
  toggleSettings: () => Promise<void>
  setOpenMenu: (open: OpenMenu) => Promise<void>
  setEndpoint: (endpoint: string) => Promise<void>
  setContext: (value: string) => Promise<void>
}

// Desktop measures box widths in character cells. This matches its 28 px control height.
const settingsButtonColumns = 3.75
const chevronSize = 14
const selectLimit = 64
const searchModels = ':search'

const effortLabels: Record<Thinking, string> = {
  off: 'Off', on: 'On', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra', max: 'Max',
}

export const modeLabels: Record<Mode | 'never', string> = { full: 'Full', subagent: 'Subagents', never: 'Off' }
const modeOptions = Object.entries(modeLabels).map(([value, label]) => ({ value, label }))

const contextPresets = [65_536, 131_072, 262_144, 524_288, 1_048_576]

function contextLengthLabel(tokens: number): string {
  for (const [size, unit] of [[1_048_576, 'M'], [1_000_000, 'M'], [1024, 'K'], [1000, 'K']] as const) {
    if (tokens % size === 0) return `${tokens / size}${unit}`
  }
  return tokens.toLocaleString('en-US')
}

function contextLengthOptions(window: ModelWindow | undefined) {
  const limit = window?.detected ?? window?.maximum ?? Infinity
  const sizes = new Set(contextPresets.filter(size => size <= limit))
  if (window?.defaultContext && window.defaultContext <= limit) sizes.add(window.defaultContext)
  if (window?.override) sizes.add(window.override)
  const options = [...sizes].sort((a, b) => a - b).map(size => {
    const label = contextLengthLabel(size)
    if (size === window?.override && window.effective && window.effective < size) {
      return { value: String(size), label: `${label} (using ${contextLengthLabel(window.effective)})` }
    }
    return { value: String(size), label }
  })
  const label = window?.detected ? `Auto (${contextLengthLabel(window.detected)})` : 'Auto'
  return [{ value: 'auto', label }, ...options]
}

function subagentLabel(models: string[], main: string) {
  const first = models[0]
  if (!first) return
  const count = `${models.length} ${models.length === 1 ? 'subagent' : 'subagents'}`
  const distinct = new Set(models).size
  if (distinct > 1) return `${count} · ${distinct} models`
  return first === main ? count : `${count} · ${displayName(first)}`
}

export async function renderUI($: EngineInterface, e: RenderInput<'AbovePrompt'>, state: ViewState & { route: ReturnType<typeof route> }, actions: UIActions) {
  const els = $.ui.resolve(e)
  const { Box, Button, Input, Select, Text } = els
  const { preferences } = state
  const { mode, model } = state.route
  const effort = preferences.mode === 'full' ? preferences.fullEffort : preferences.subagentEffort
  const selected = state.models.find(one => one.name === model)
  const window = state.modelWindow?.model === model && state.modelWindow.endpoint === state.endpoint ? state.modelWindow : undefined
  const efforts = selected?.efforts ?? []
  const currentEffort = effort && efforts.includes(effort) ? effort : selected?.defaultEffort
  const isTerminal = e.surface === 'terminal'
  const isDesktop = e.surface === 'desktop'
  const Svg = isDesktop && 'Svg' in els ? els.Svg : undefined
  const closeIcon = isDesktop ? '✕' : '×'
  const settingsIcon = state.settingsOpen ? closeIcon : '⋯'
  const settingsName = state.settingsOpen ? 'Close Ollama settings' : 'Open Ollama settings'
  const menuKey = state.openMenu?.key
  const advanced = menuKey === 'advanced'
  const openRow = (menuKey === 'model' || isTerminal && (menuKey === 'compact-mode' || menuKey === 'effort')) ? menuKey : undefined
  const stackedFields = e.props.bodyColumns < 52
  const settingsGap = isDesktop ? 'sm' : isTerminal ? 0 : 0.5
  const field = (label: string, control: (inlineLabel?: string) => RenderElement, expanded = false) => {
    if (!isDesktop) return control(label)
    return <Box key={label} flexDirection={stackedFields ? 'column' : 'row'}
      alignItems={stackedFields || expanded ? 'flex-start' : 'center'} columnGap="md" rowGap="xs">
      <Box width={stackedFields ? undefined : 15} flexShrink={0}><Text dimColor>{label}</Text></Box>
      <Box flexDirection="column" alignItems="flex-start" width={stackedFields ? '100%' : undefined} minWidth={0} flexShrink={1}>
        {control()}
      </Box>
    </Box>
  }
  const picker = (menu: Menu) => isTerminal || menu.searchable
    ? pickerMenu($, e, state.openMenu, menu, actions.setOpenMenu)
    : <Select key={menu.key} label={menu.label} value={menu.value} options={menu.options} onSelect={menu.onSelect} />
  const disclosure = (key: string, label: string, subject: string, expanded: boolean, onPress: () => Promise<void>) => {
    if (!Svg) return <Button key={key} plain dimColor label={`${label} ${expanded ? '˄' : '˅'}`} onPress={onPress} />
    // Let the native button size both layers. The chevron sits in the space after
    // the label, behind the button so the whole disclosure receives the click.
    return <Box key={`${key}-control`} flexDirection="column" alignItems="stretch" flexShrink={0}>
      <Box height={0} flexShrink={0} flexDirection="row" justifyContent="flex-end" alignItems="flex-start"
        paddingRight={0.75} overflow="visible">
        <Box paddingTop={0.375}>
          <Svg source={chevronSvg(expanded ? 'up' : 'down')} alt={`${expanded ? 'Collapse' : 'Expand'} ${subject}`}
            width={chevronSize} height={chevronSize} />
        </Box>
      </Box>
      <Box position="relative" flexDirection="column" alignItems="stretch" overflow="visible">
        <Button key={key} plain dimColor label={`${label}\u2003`} onPress={onPress} />
      </Box>
    </Box>
  }
  const contextValue = String(window?.override ?? 'auto')
  const native = mode === 'subagent'
  const modelId = !preferences.enabled ? '' : native ? await $.session.model().catch(() => '') : model
  const summary = preferences.enabled ? displayName(native && modelId === 'default' ? '' : modelId) : ''
  const subagents = state.workers && subagentLabel(state.workers.map(worker => worker.model), native ? '' : modelId)
  const notice = state.notice || (preferences.enabled || state.settingsOpen ? state.connectionIssue : undefined)
  const warning = state.routingWarning
  function modelControl(label?: string) {
    const searchable = !isDesktop || openRow === 'model'
    const rows = isDesktop || openRow === 'model' ? modelChoices(state.models, model) : selected ? [selected] : []
    // Desktop rejects the entire bar if a Select has more than 64 options.
    const limit = selectLimit - (selected ? 0 : 1)
    const overflow = !searchable && rows.length > limit
    if (overflow) {
      rows.length = limit - 1
      if (selected && !rows.includes(selected)) rows[rows.length - 1] = selected
    }
    const options = rows.map(one => ({ value: one.name, label: modelLabel(one) }))
    if (!model) options.unshift({ value: '', label: 'Choose model' })
    else if (!selected) {
      const checked = window || state.connectionIssue || state.models.length
      options.unshift({ value: model, label: checked ? `${model} (unavailable)` : model })
    }
    if (overflow) options.push({ value: searchModels, label: 'Search all models…' })
    return picker({ key: 'model', label, value: model, options, searchable,
      onSelect: value => overflow && value === searchModels ? actions.setOpenMenu({ key: 'model' }) : actions.setModel(value) })
  }
  const mainEffort = native ? undefined : currentEffort
  const summaryEffort = mainEffort === 'on' || mainEffort === 'off'
    ? `Thinking ${mainEffort}` : mainEffort ? effortLabels[mainEffort] : undefined
  return (
    <Box key="ollama-bar" flexDirection="column" paddingX={1} rowGap={isTerminal ? 0 : 0.5}>
      <Box key="summary" flexDirection="row" alignItems="center" flexWrap="wrap" columnGap={1}>
        <Box flexDirection="row" alignItems="center" flexWrap="wrap" columnGap={1} flexGrow={1} flexShrink={1} minWidth={0}>
          {summary ? <Text key="summary-status" weight="bold" color={native ? 'claude' : undefined} wrap="truncate-end">{summary}</Text> : null}
          {preferences.enabled && summaryEffort ? <Text key="summary-effort" dimColor wrap="truncate-end">{summaryEffort}</Text> : null}
          {subagents ? <Text key="summary-subagents" dimColor wrap="truncate-end">{subagents}</Text> : null}
        </Box>
        {picker({ key: 'compact-mode', label: '', value: mode === 'choose' ? '' : mode === 'off' ? 'never' : mode,
          options: mode === 'choose' ? [{ value: '', label: 'Choose mode' }, ...modeOptions] : modeOptions,
          onSelect: async value => { if (value) await actions.setMode(value as Mode | 'never') } })}
        {isDesktop ? (
          <Box key="settings-control" flexDirection="row" alignItems="center" columnGap={0} flexShrink={0}>
            <Box width={settingsButtonColumns} flexShrink={0} alignItems="center" justifyContent="center">
              <Text dimColor>{settingsIcon}</Text>
            </Box>
            {/* Desktop paints the button's rounded corners beyond the height of this row. */}
            <Box width={settingsButtonColumns} marginLeft={-settingsButtonColumns} flexShrink={0} alignItems="stretch" overflow="visible">
              <Button key="settings" plain dimColor label={`\u2003\u2003${settingsName}`} onPress={actions.toggleSettings} />
            </Box>
          </Box>
        ) : (
          <Button key="settings" plain dimColor label={settingsName} onPress={actions.toggleSettings}>
            {settingsIcon}
          </Button>
        )}
      </Box>
      {preferences.enabled && warning?.model === model && (!native || warning.worker) ? (
        <Text key="held-off" color="warning">{HELD_OFF}</Text>
      ) : null}
      {notice ? <Text key="notice">{notice}</Text> : null}
      {state.settingsOpen ? (
        <Box key="settings-panel" flexDirection="column" paddingTop={isDesktop ? 'md' : undefined} rowGap={settingsGap}>
          {!openRow || openRow === 'model' ? field('Model', modelControl, openRow === 'model') : null}
          {efforts.length > 0 && (!openRow || openRow === 'effort') ? field('Effort', label => picker({ key: 'effort', label, value: currentEffort ?? '',
            options: efforts.map(value => ({ value, label: effortLabels[value] })),
            onSelect: value => actions.setEffort(value === selected?.defaultEffort ? undefined : value as Thinking) })) : null}
          {!openRow ? (
            // Offset Desktop's button padding to line the text up with the field labels.
            <Box alignSelf="flex-start" marginLeft={isDesktop ? -1.25 : undefined}>
              {disclosure('advanced', 'Advanced', 'advanced settings', advanced,
                () => actions.setOpenMenu(advanced ? null : { key: 'advanced' }))}
            </Box>
          ) : null}
          {advanced ? <Box key="settings-details" flexDirection="column" rowGap={settingsGap}>
            {model ? field('Context length', label => <Select key={`context-${state.endpoint}-${model}`} label={label} value={contextValue}
              options={contextLengthOptions(window)}
              onSelect={value => value !== contextValue ? actions.setContext(value) : undefined} />) : null}
            {field('Ollama address', label => <Input key="endpoint" label={label} value={state.endpoint}
              placeholder="http://localhost:11434" submitLabel={isTerminal ? '' : 'Save'} onSubmit={actions.setEndpoint} />)}
          </Box> : null}
        </Box>
      ) : null}
    </Box>
  )
}
