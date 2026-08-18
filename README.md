# dsh-project-env

Project-type aware meta-doc loader for DeepSeek Harness (`dsh`). It turns a project's
`ARCHITECTURE.md` / `DESIGN.md` / `FLOWS.md` / `DOMAIN.md` / `DEPLOY.md` / `DECISIONS.md`
into **addressable sections** for the coding agent, instead of loading whole docs into
the prompt.

## Install

```sh
# local checkout
npx dsh plugin --profile web add ./dsh-project-env

# tarball
npm pack
npx dsh plugin --profile web add ./dsh-project-env-0.1.0.tgz
```

The package declares `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`, so
`dsh plugin` appends it to the profile's bundle layer list automatically.

## How it works

1. On each prompt assembly the plugin reads the agent's `session.header.cwd`.
2. It walks upwards looking for `.dsh/project-env.yml` (configurable via `configName`).
3. It registers a compact **index** prompt section (`project-env`, order 120) listing the
   allowed anchors only.
4. It registers a `meta_section` tool that pulls **one section at a time** from the
   source-of-truth docs; only anchors declared in `project-env.yml` are allowed.
5. It registers `/env` and `/env-load` human commands.

## project-env.yml

```yaml
kind: python-ml
defaultSurface: backend

surfaces:
  backend:
    cwd: backend_v2
    env:
      RUN: uvicorn app.main:app --reload --port 8000
      VENV: .venv
    meta:
      - kind: architecture
        file: ARCHITECTURE.md
        always: ["0 决策摘要"]
        sections: ["2 限界上下文", "10 ADR"]
      - kind: domain
        file: DOMAIN.md
        sections: ["5 模型与焦炭塔区段"]
      - kind: flow
        file: FLOWS.md
        flows: []
  frontend:
    cwd: frontend
    env:
      RUN: pnpm dev
    meta:
      - kind: design
        file: DESIGN.md
        always: ["0 定位与原则"]
        sections: ["1 Design Tokens", "4 术语注册表"]
```

- `cwd` is relative to the project root (the directory containing `.dsh`); the active
  surface is the one whose resolved cwd equals the agent cwd.
- `always` anchors are only listed in the index as the recommended pre-read set; the model
  still pulls them through `meta_section`.
- `flows: []` means the repo has no machine-checked flow doc; the plugin reports that
  explicitly instead of guessing.

## Model usage

```
meta_section(kind="architecture", anchor="0 决策摘要")
```

Unknown anchors fail loud with the allowed list, so the model can correct itself without
reading legacy or out-of-scope docs.

## Commands

- `/env` — show the active surface and addressable sections.
- `/env-load architecture "0 决策摘要"` — load one section into the UI result.

## Configuration

```yaml
# patch layer (profile cordis.patch.yml or a --patch overlay)
- id: project-env
  config:
    configName: .dsh/project-env.yml
    defaultMaxBytes: 8000
    fallbackKind: unknown
```

## License

MIT
