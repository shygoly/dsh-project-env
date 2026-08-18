import fs from 'node:fs'
import path from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import YAML from 'yaml'

export const name = 'project-env'
export const inject = ['tools', 'systemPrompt', 'commands']

export const Config = Schema.object({
  configName: Schema.string().default('.dsh/project-env.yml'),
  fallbackKind: Schema.string().default('unknown'),
  defaultMaxBytes: Schema.number().default(8000),
})

export function apply(ctx, config) {
  const service = new ProjectEnvService(config)

  ctx.systemPrompt.section({
    name: 'project-env',
    order: 120,
    text: (context) => service.renderIndex(context),
  })

  ctx.tools.register(metaSectionTool(service))

  ctx.commands.register({
    name: 'env',
    description: 'Show the active project environment and its source-of-truth sections.',
    handler: (invocation) => {
      const text = service.renderEnv(invocation.agent)
      return { kind: 'success', text }
    },
  })

  ctx.commands.register({
    name: 'env-load',
    description: 'Load one project meta section by kind and anchor (e.g. /env-load architecture "0 决策摘要").',
    input: { hint: 'kind anchor [maxBytes]' },
    handler: (invocation) => {
      const raw = invocation.rawInput.trim()
      const match = /^(\S+)\s+(\S.+)$/.exec(raw)
      if (!match) {
        return { kind: 'error', text: 'usage: /env-load <kind> <anchor> [maxBytes], e.g. /env-load architecture "0 决策摘要"' }
      }
      const [, kind, rest] = match
      const [anchor, maxBytesRaw] = splitAnchor(rest)
      try {
        const text = service.readSection(invocation.agent, kind, anchor, parseMaxBytes(maxBytesRaw, config.defaultMaxBytes))
        return { kind: 'success', text }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },
  })
}

class ProjectEnvService {
  constructor(config) {
    this.config = config
    this.cache = new Map()
  }

  renderIndex(context) {
    try {
      const cwd = this.cwdFor(context)
      const env = this.loadFor(cwd)
      if (!env) return ''
      const surface = this.selectSurface(env, cwd)
      const root = env.root
      const lines = [
        `[project-env] kind=${env.kind} surface=${surface ? surface.name : 'none'} root=${root}`,
        'Source-of-truth docs are addressable. Use meta_section(kind, anchor) to pull ONE section on demand.',
      ]
      for (const entry of surface?.meta ?? []) lines.push(this.formatMetaEntry(entry))
      if (!surface?.meta?.length) lines.push('No meta pointers declared for this surface.')
      return lines.join('\n')
    } catch (error) {
      return `[project-env] index unavailable: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  renderEnv(agent) {
    const cwd = agent?.session?.header?.cwd ?? process.cwd()
    const env = this.loadFor(cwd)
    if (!env) return `no project-env.yml found above ${cwd}`
    const surface = this.selectSurface(env, cwd)
    const lines = [
      `project root: ${env.root}`,
      `kind: ${env.kind}`,
      `surface: ${surface?.name ?? 'none'}`,
      `surfaces: ${env.surfaces.map((s) => s.name + (s === surface ? ' (active)' : '')).join(', ')}`,
    ]
    for (const entry of surface?.meta ?? []) lines.push(this.formatMetaEntry(entry))
    return lines.join('\n')
  }

  readSection(agent, kind, anchor, maxBytes = this.config.defaultMaxBytes) {
    const cwd = agent?.session?.header?.cwd ?? process.cwd()
    const env = this.loadFor(cwd)
    if (!env) throw new Error(`no project-env.yml found above ${cwd}`)
    const surface = this.selectSurface(env, cwd)
    if (!surface) throw new Error('no surface declared')
    const root = env.root
    const matches = (surface.meta ?? []).filter((entry) => entry.kind === kind)
    if (matches.length === 0) throw new Error(`no "${kind}" meta declared for surface "${surface.name}"`)
    const entry = matches[0]
    const allowed = [...(entry.always ?? []), ...(entry.sections ?? []), ...(entry.flows ?? [])]
    const needle = String(anchor).toLowerCase()
    if (!allowed.some((a) => String(a).toLowerCase() === needle)) {
      throw new Error(`unknown "${kind}" anchor "${anchor}". Allowed: ${allowed.join(', ') || '(none)'}`)
    }
    const file = path.resolve(root, entry.file)
    if (!fs.existsSync(file)) throw new Error(`meta file not found: ${entry.file}`)
    const markdown = fs.readFileSync(file, 'utf8')
    return truncate(extractSection(markdown, anchor), maxBytes)
  }

  loadFor(cwd) {
    const file = findUp(path.resolve(cwd), this.config.configName)
    if (!file) return undefined
    const stat = fs.statSync(file)
    const cached = this.cache.get(file)
    if (cached && cached.mtimeMs === stat.mtimeMs) return cached.value
    const doc = YAML.parse(fs.readFileSync(file, 'utf8'))
    if (!doc || typeof doc !== 'object') throw new Error(`${file} must contain a YAML mapping`)
    const root = projectRoot(file, this.config.configName)
    const env = normalizeProjectEnv(doc, file, root, this.config.fallbackKind)
    this.cache.set(file, { mtimeMs: stat.mtimeMs, value: env })
    return env
  }

  cwdFor(context) {
    const agent = context?.agent
    if (agent?.session?.header?.cwd) return agent.session.header.cwd
    return process.cwd()
  }

  selectSurface(env, cwd) {
    const root = path.dirname(env.file)
    const target = path.resolve(cwd)
    for (const surface of env.surfaces) {
      if (path.resolve(root, surface.cwd) === target) return surface
    }
    if (env.defaultSurface) {
      const found = env.surfaces.find((s) => s.name === env.defaultSurface)
      if (found) return found
    }
    return env.surfaces[0] ?? null
  }

  formatMetaEntry(entry) {
    const parts = [`- ${entry.kind}: ${entry.file}`]
    if (entry.always?.length) parts.push(`always=[${entry.always.join(' | ')}]`)
    if (entry.sections?.length) parts.push(`sections=[${entry.sections.join(' | ')}]`)
    if (entry.flows?.length) parts.push(`flows=[${entry.flows.join(' | ')}]`)
    return parts.join(' ')
  }
}

function metaSectionTool(service) {
  return {
    name: 'meta_section',
    description: 'Read ONE section of the current project source-of-truth docs (architecture/design/domain/flow/deploy/decisions/trust). Only anchors declared in project-env.yml are allowed; unknown anchors fail with the allowed list.',
    parameters: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['architecture', 'design', 'domain', 'flow', 'deploy', 'decisions', 'trust'],
          description: 'Which meta document to read.',
        },
        anchor: {
          type: 'string',
          description: 'Exact section heading or flow anchor listed in project-env.yml (e.g. "0 决策摘要").',
        },
        maxBytes: {
          type: 'integer',
          description: 'Maximum section bytes to return. Defaults to plugin config.',
        },
      },
      required: ['kind', 'anchor'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      const kind = args?.kind
      const anchor = args?.anchor
      const maxBytes = Number.isFinite(args?.maxBytes) && args.maxBytes > 0 ? args.maxBytes : service.config.defaultMaxBytes
      return service.readSection(exec?.agent, kind, anchor, maxBytes)
    },
  }
}

function parseMaxBytes(raw, fallback) {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function splitAnchor(rest) {
  const trimmed = rest.trim()
  const quote = trimmed[0]
  if (quote === '"' || quote === "'") {
    const end = trimmed.indexOf(quote, 1)
    if (end > 0) return [trimmed.slice(1, end), trimmed.slice(end + 1).trim()]
  }
  const parts = trimmed.split(/\s+(.+)/)
  return [parts[0], parts[1]]
}

function normalizeProjectEnv(doc, file, root, fallbackKind) {
  let surfaces = []
  if (Array.isArray(doc.surfaces)) {
    surfaces = doc.surfaces.map((s, i) => normalizeSurface(s, `surface${i + 1}`))
  } else if (doc.surfaces && typeof doc.surfaces === 'object') {
    surfaces = Object.entries(doc.surfaces).map(([name, s]) => normalizeSurface({ ...s, name: s?.name ?? name }, name))
  } else if (doc.meta) {
    surfaces = [normalizeSurface({ ...doc, name: doc.name ?? 'default' }, doc.name ?? 'default')]
  } else {
    surfaces = [normalizeSurface({ name: 'default', cwd: '.', meta: [] }, 'default')]
  }
  return { file, root, kind: doc.kind ?? fallbackKind, defaultSurface: doc.defaultSurface ?? null, surfaces }
}

function normalizeSurface(surface, fallbackName) {
  const name = surface.name ?? fallbackName
  const cwd = surface.cwd ?? '.'
  return { name, cwd, env: surface.env ?? {}, meta: normalizeMeta(surface.meta ?? []) }
}

function normalizeMeta(rawMeta) {
  const list = Array.isArray(rawMeta) ? rawMeta : Object.entries(rawMeta ?? {}).map(([kind, entry]) => ({ kind, ...entry }))
  return list.map((entry) => {
    if (!entry.kind) throw new Error('each meta entry needs a "kind"')
    return {
      kind: entry.kind,
      file: entry.file,
      always: toStrings(entry.always),
      sections: toStrings(entry.sections),
      flows: toStrings(entry.flows),
    }
  })
}

function toStrings(value) {
  if (value === undefined || value === null) return []
  if (Array.isArray(value)) return value.map((v) => String(v))
  return [String(value)]
}

function findUp(start, configName) {
  let dir = path.resolve(start)
  const basename = path.basename(configName)
  while (true) {
    const exact = path.join(dir, configName)
    if (isFile(exact)) return exact
    if (basename !== configName) {
      const bare = path.join(dir, basename)
      if (isFile(bare)) return bare
    }
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

function projectRoot(file, configName) {
  let root = path.dirname(file)
  const rel = path.dirname(configName)
  const parts = rel === '.' ? [] : rel.split(path.sep)
  for (const part of parts) {
    if (part === '' || part === '.') continue
    root = path.dirname(root)
  }
  return root
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

function extractSection(markdown, anchor) {
  const lines = markdown.split('\n')
  const headings = []
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[i])
    if (match) headings.push({ level: match[1].length, title: match[2].trim(), index: i })
  }
  const needle = String(anchor).trim().toLowerCase()
  let hit = headings.find((h) => h.title.toLowerCase() === needle)
  if (!hit) hit = headings.find((h) => h.title.toLowerCase().includes(needle) || needle.includes(h.title.toLowerCase()))
  if (!hit) {
    const available = headings.map((h) => h.title).filter(Boolean).slice(0, 20)
    throw new Error(`anchor "${anchor}" not found. Available headings: ${available.join(' | ') || '(none)'}`)
  }
  const end = headings.find((h) => h.index > hit.index && h.level <= hit.level)?.index ?? lines.length
  return lines.slice(hit.index, end).join('\n').trim()
}

function truncate(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  const slice = buf.subarray(0, maxBytes).toString('utf8')
  return `${slice}\n\n[project-env] section truncated at ${maxBytes} bytes; total ${buf.length} bytes. Use read_file/grep for the rest.`
}
