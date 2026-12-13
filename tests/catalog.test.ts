import { expect, test } from 'claude-code/testing'
import { modelChoices, modelLabel } from '../hooks/catalog'

const model = (name: string) => ({ name, isCloud: /[:-]cloud$/.test(name) })

test('the picker collapses local latest aliases while keeping selected IDs and cloud variants distinct', () => {
  const models = ['glm-5.3:cloud', 'glm-5.3:latest-cloud', 'glm-5.3', 'glm-5.3:latest', 'glm-5.3:q4'].map(model)
  const choices = modelChoices(models)
  expect(choices.map(item => item.name)).toEqual(['glm-5.3', 'glm-5.3:cloud', 'glm-5.3:latest-cloud', 'glm-5.3:q4'])
  expect(choices.map(modelLabel)).toEqual(['GLM 5.3', 'GLM 5.3 · Cloud', 'GLM 5.3 (latest) · Cloud', 'GLM 5.3 (q4)'])
  const selected = modelChoices(models, 'glm-5.3:latest').map(item => item.name)
  expect(selected).toContain('glm-5.3:latest')
  expect(selected).not.toContain('glm-5.3')
  expect(modelChoices([...models].reverse(), 'glm-5.3:latest').map(item => item.name)).toEqual(selected)
})

test('available recommendations lead the picker with friendly labels and no invented models', () => {
  const models = ['other', 'deepseek-v4.1-flash:cloud', 'kimi-k3.1-pro:cloud', 'kimi-k3.1:cloud'].map(model)
  const choices = modelChoices(models)
  expect(choices.map(item => item.name)).toEqual(['kimi-k3.1-pro:cloud', 'deepseek-v4.1-flash:cloud', 'kimi-k3.1:cloud', 'other'])
  expect(choices.map(modelLabel)).toEqual(['Kimi K3.1 Pro · Cloud · Recommended', 'DeepSeek v4.1 Flash · Cloud · Recommended', 'Kimi K3.1 · Cloud', 'Other'])
  expect(modelChoices([model('other')]).map(item => item.name)).toEqual(['other'])
})
