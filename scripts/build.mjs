import { cp, mkdir, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

function check(program, args) {
  const result = spawnSync(program, args, { stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

// Claude generates the local tsconfig and declarations when it loads the mod.
// A fresh checkout can typecheck against the CLI's own declarations directly.
const generated = existsSync('.claude-plugin/types/tsconfig.json')
const validate = process.argv.includes('--validate')
if (generated) check(process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit'])
if (!generated || validate) check('claude', ['plugin', 'validate', '.', '--strict'])
if (process.argv.includes('--check')) process.exit(0)

const target = 'dist/ollama'
await rm(target, { recursive: true, force: true })
await mkdir(`${target}/.claude-plugin`, { recursive: true })
await mkdir(`${target}/scripts`, { recursive: true })
await cp('scripts/desktop-context.mjs', `${target}/scripts/desktop-context.mjs`)
await cp('scripts/model-picker.mjs', `${target}/scripts/model-picker.mjs`)
await cp('scripts/plugin-installation.mjs', `${target}/scripts/plugin-installation.mjs`)
await cp('scripts/migrate-settings.mjs', `${target}/scripts/migrate-settings.mjs`)
for (const path of ['hooks', 'types', 'README.md']) await cp(path, `${target}/${path}`, { recursive: true })
for (const path of ['plugin.json', 'marketplace.json']) await cp(`.claude-plugin/${path}`, `${target}/.claude-plugin/${path}`)
if (validate) check('claude', ['plugin', 'validate', target, '--strict'])
