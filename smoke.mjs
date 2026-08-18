import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

function mockCtx() {
  const collected = { sections: [], tools: [], commands: [] }
  const ctx = {
    systemPrompt: { section(section) { collected.sections.push(section); return () => {} } },
    tools: { register(tool) { collected.tools.push(tool); return () => {} } },
    commands: { register(command) { collected.commands.push(command); return () => {} } },
    effect: () => () => {},
  }
  ctx.collected = collected
  return ctx
}

test('registers index section, meta_section tool and /env commands', () => {
  const ctx = mockCtx()
  apply(ctx, { configName: '.dsh/project-env.yml', fallbackKind: 'unknown', defaultMaxBytes: 8000 })
  assert.equal(ctx.collected.sections.length, 1)
  assert.equal(ctx.collected.tools.length, 1)
  assert.equal(ctx.collected.commands.length, 2)
})

test('meta_section reads only declared anchors and fails loud on undeclared ones', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-project-env-'))
  const backend = path.join(root, 'backend_v2')
  fs.mkdirSync(backend, { recursive: true })
  fs.writeFileSync(path.join(root, 'ARCHITECTURE.md'), '# 架构设计\n## 0 决策摘要\n锁定 CatBoost。\n## 2 限界上下文\n后端与前端。\n')
  fs.writeFileSync(path.join(root, 'DESIGN.md'), '# DESIGN\n## 0 定位与原则\n深色唯一。\n## 4 术语注册表\nA/B/C/D。\n')
  fs.mkdirSync(path.join(root, '.dsh'))
  fs.writeFileSync(path.join(root, '.dsh/project-env.yml'), [
    'kind: python-ml',
    'surfaces:',
    '  backend:',
    '    cwd: backend_v2',
    '    meta:',
    '      - kind: architecture',
    '        file: ARCHITECTURE.md',
    '        always: ["0 决策摘要"]',
    '        sections: ["2 限界上下文"]',
    '      - kind: design',
    '        file: DESIGN.md',
    '        sections: ["0 定位与原则"]',
  ].join('\n'))

  const ctx = mockCtx()
  apply(ctx, { configName: '.dsh/project-env.yml', fallbackKind: 'unknown', defaultMaxBytes: 8000 })
  const agent = { session: { header: { cwd: backend } } }
  const index = ctx.collected.sections[0].text({ agent })
  assert.match(index, /kind=python-ml surface=backend/)
  const tool = ctx.collected.tools[0]
  const section = await tool.execute({ kind: 'architecture', anchor: '0 决策摘要', maxBytes: 1000 }, { agent })
  assert.match(section, /锁定 CatBoost/)
  await assert.rejects(
    () => tool.execute({ kind: 'design', anchor: '4 术语注册表' }, { agent }),
    /Allowed: 0 定位与原则/,
  )
})
