import type { RuntimeDriverKind, RuntimeProviderId } from './runtime-descriptors'

export type RuntimeCliId = Exclude<RuntimeProviderId, 'local_builtin'>

export interface RuntimeInstallerDescriptor {
  readonly strategy: 'official_script'
  readonly posixUrl?: string
  readonly windowsUrl?: string
  readonly documentationUrl: string
  readonly timeoutMs: number
}

export interface RuntimeManualInstallDescriptor {
  readonly commands: Partial<Record<NodeJS.Platform, readonly string[]>>
  readonly documentationUrl: string
}

export interface RuntimeCliDescriptor {
  readonly runtimeId: RuntimeCliId
  readonly label: string
  readonly kind: 'agent' | 'media'
  readonly driverKind: RuntimeDriverKind
  readonly binaryNames: readonly string[]
  readonly defaultInstallDirs: Partial<Record<NodeJS.Platform, readonly string[]>>
  readonly installer?: RuntimeInstallerDescriptor
  readonly manualInstall: RuntimeManualInstallDescriptor
  readonly version: {
    readonly args: readonly string[]
    readonly minimum?: string
    readonly protocolArgs?: readonly string[]
  }
  readonly auth: {
    readonly methods: readonly ('browser' | 'deviceCode' | 'terminal' | 'credentials')[]
    readonly documentationUrl: string
  }
  readonly supportsManagedRuntime: false
}

const DEFAULT_INSTALL_DIRS: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  darwin: ['~/.local/bin', '~/.bun/bin', '~/.volta/bin', '~/.asdf/shims', '/opt/homebrew/bin', '/usr/local/bin'],
  linux: ['~/.local/bin', '~/.bun/bin', '~/.volta/bin', '~/.asdf/shims', '/usr/local/bin'],
  win32: ['%APPDATA%\\npm', '%LOCALAPPDATA%\\agy\\bin']
}

export const RUNTIME_CLI_DESCRIPTORS = Object.freeze({
  cli_agy: {
    runtimeId: 'cli_agy',
    label: 'Antigravity CLI (agy)',
    kind: 'agent',
    driverKind: 'acp',
    binaryNames: ['agy', 'antigravity'],
    defaultInstallDirs: {
      ...DEFAULT_INSTALL_DIRS,
      darwin: [...(DEFAULT_INSTALL_DIRS.darwin ?? []), '~/.local/bin'],
      win32: ['%LOCALAPPDATA%\\agy\\bin', '%APPDATA%\\npm']
    },
    installer: {
      strategy: 'official_script',
      posixUrl: 'https://antigravity.google/cli/install.sh',
      windowsUrl: 'https://antigravity.google/cli/install.ps1',
      documentationUrl: 'https://antigravity.google/docs/cli',
      timeoutMs: 900_000
    },
    manualInstall: {
      commands: {
        darwin: ['curl -fsSL https://antigravity.google/cli/install.sh | sh'],
        linux: ['curl -fsSL https://antigravity.google/cli/install.sh | sh']
      },
      documentationUrl: 'https://antigravity.google/docs/cli'
    },
    version: { args: ['--version'] },
    auth: {
      methods: ['browser', 'deviceCode'],
      documentationUrl: 'https://antigravity.google/docs/cli/authentication'
    },
    supportsManagedRuntime: false
  },
  cli_codex: {
    runtimeId: 'cli_codex',
    label: 'Codex CLI (codex)',
    kind: 'agent',
    driverKind: 'codex_app_server',
    binaryNames: ['codex'],
    defaultInstallDirs: DEFAULT_INSTALL_DIRS,
    manualInstall: {
      commands: {
        darwin: ['npm i -g @openai/codex'],
        linux: ['npm i -g @openai/codex'],
        win32: ['npm i -g @openai/codex']
      },
      documentationUrl: 'https://developers.openai.com/codex/cli/'
    },
    version: { args: ['--version'], protocolArgs: ['app-server', '--help'] },
    auth: {
      methods: ['browser', 'terminal', 'credentials'],
      documentationUrl: 'https://developers.openai.com/codex/cli/authentication/'
    },
    supportsManagedRuntime: false
  },
  cli_claude: {
    runtimeId: 'cli_claude',
    label: 'Claude Code (claude)',
    kind: 'agent',
    driverKind: 'structured_cli',
    binaryNames: ['claude'],
    defaultInstallDirs: DEFAULT_INSTALL_DIRS,
    installer: {
      strategy: 'official_script',
      posixUrl: 'https://claude.ai/install.sh',
      windowsUrl: 'https://claude.ai/install.ps1',
      documentationUrl: 'https://docs.anthropic.com/en/docs/claude-code/setup',
      timeoutMs: 900_000
    },
    manualInstall: {
      commands: {
        darwin: ['curl -fsSL https://claude.ai/install.sh | bash', 'npm i -g @anthropic-ai/claude-code'],
        linux: ['curl -fsSL https://claude.ai/install.sh | bash', 'npm i -g @anthropic-ai/claude-code'],
        win32: ['npm i -g @anthropic-ai/claude-code']
      },
      documentationUrl: 'https://docs.anthropic.com/en/docs/claude-code/setup'
    },
    version: { args: ['--version'] },
    auth: {
      methods: ['browser', 'terminal'],
      documentationUrl: 'https://docs.anthropic.com/en/docs/claude-code/setup'
    },
    supportsManagedRuntime: false
  },
  cli_gemini: {
    runtimeId: 'cli_gemini',
    label: 'Gemini CLI (gemini)',
    kind: 'agent',
    driverKind: 'structured_cli',
    binaryNames: ['gemini'],
    defaultInstallDirs: DEFAULT_INSTALL_DIRS,
    manualInstall: {
      commands: {
        darwin: ['npm i -g @google/gemini-cli'],
        linux: ['npm i -g @google/gemini-cli'],
        win32: ['npm i -g @google/gemini-cli']
      },
      documentationUrl: 'https://github.com/google-gemini/gemini-cli'
    },
    version: { args: ['--version'] },
    auth: {
      methods: ['browser', 'credentials'],
      documentationUrl: 'https://github.com/google-gemini/gemini-cli'
    },
    supportsManagedRuntime: false
  },
  cli_dsh: {
    runtimeId: 'cli_dsh',
    label: 'DSH · 内置（随应用提供）',
    kind: 'agent',
    driverKind: 'acp',
    binaryNames: ['dsh'],
    defaultInstallDirs: DEFAULT_INSTALL_DIRS,
    manualInstall: {
      commands: {},
      documentationUrl: 'https://github.com/deepseek-ai/dsh'
    },
    version: { args: ['--version'], protocolArgs: ['--profile', 'acp', '--help'] },
    auth: {
      methods: ['terminal', 'browser', 'credentials'],
      documentationUrl: 'https://github.com/deepseek-ai/dsh'
    },
    supportsManagedRuntime: false
  },
  cli_dsh_external: {
    runtimeId: 'cli_dsh_external',
    label: 'DSH · 外置（本机安装）',
    kind: 'agent', driverKind: 'acp', binaryNames: ['dsh'], defaultInstallDirs: DEFAULT_INSTALL_DIRS,
    manualInstall: { commands: { darwin: ['npm i -g @deepseek-ai/dsh'], linux: ['npm i -g @deepseek-ai/dsh'], win32: ['npm i -g @deepseek-ai/dsh'] }, documentationUrl: 'https://github.com/deepseek-ai/dsh' },
    version: { args: ['--version'], protocolArgs: ['--profile', 'acp', '--help'] },
    auth: { methods: ['terminal', 'browser', 'credentials'], documentationUrl: 'https://github.com/deepseek-ai/dsh' },
    supportsManagedRuntime: false
  },
  cli_mcode: {
    runtimeId: 'cli_mcode',
    label: 'MiniMax Code (mcode)',
    kind: 'agent',
    driverKind: 'acp',
    binaryNames: ['mcode'],
    defaultInstallDirs: DEFAULT_INSTALL_DIRS,
    manualInstall: {
      commands: {
        darwin: ['npm i -g @minimax-ai/code'],
        linux: ['npm i -g @minimax-ai/code'],
        win32: ['npm i -g @minimax-ai/code']
      },
      documentationUrl: 'https://github.com/MiniMax-AI/code'
    },
    version: { args: ['--version'] },
    auth: {
      methods: ['browser', 'credentials'],
      documentationUrl: 'https://github.com/MiniMax-AI/code'
    },
    supportsManagedRuntime: false
  },
  cli_zcode: {
    runtimeId: 'cli_zcode',
    label: 'ZCode CLI (zcode)',
    kind: 'agent',
    driverKind: 'zcode_app_server',
    binaryNames: ['zcode'],
    defaultInstallDirs: DEFAULT_INSTALL_DIRS,
    manualInstall: {
      commands: {
        darwin: ['npm i -g @zcode/cli'],
        linux: ['npm i -g @zcode/cli'],
        win32: ['npm i -g @zcode/cli']
      },
      documentationUrl: 'https://github.com/zcode-ai/zcode'
    },
    version: { args: ['--version'] },
    auth: {
      methods: ['browser', 'credentials'],
      documentationUrl: 'https://github.com/zcode-ai/zcode'
    },
    supportsManagedRuntime: false
  },
  cli_kimi: {
    runtimeId: 'cli_kimi',
    label: 'Kimi Code CLI (kimi)',
    kind: 'agent',
    driverKind: 'acp',
    binaryNames: ['kimi'],
    defaultInstallDirs: {
      ...DEFAULT_INSTALL_DIRS,
      darwin: [...(DEFAULT_INSTALL_DIRS.darwin ?? []), '~/.kimi-code/bin', '~/.local/bin'],
      linux: [...(DEFAULT_INSTALL_DIRS.linux ?? []), '~/.kimi-code/bin', '~/.local/bin']
    },
    installer: {
      strategy: 'official_script',
      posixUrl: 'https://code.kimi.ai/kimi-code/install.sh',
      windowsUrl: 'https://code.kimi.ai/kimi-code/install.ps1',
      documentationUrl: 'https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started.html',
      timeoutMs: 900_000
    },
    manualInstall: {
      commands: {
        darwin: [
          'curl -fsSL https://code.kimi.ai/kimi-code/install.sh | bash',
          'npm install -g @moonshot-ai/kimi-code'
        ],
        linux: [
          'curl -fsSL https://code.kimi.ai/kimi-code/install.sh | bash',
          'npm install -g @moonshot-ai/kimi-code'
        ],
        win32: [
          'irm https://code.kimi.ai/kimi-code/install.ps1 | iex',
          'npm install -g @moonshot-ai/kimi-code'
        ]
      },
      documentationUrl: 'https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started.html'
    },
    version: { args: ['--version'] },
    auth: {
      methods: ['deviceCode', 'credentials'],
      documentationUrl: 'https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started.html'
    },
    supportsManagedRuntime: false
  },
  cli_mmx: {
    runtimeId: 'cli_mmx',
    label: 'MiniMax CLI (mmx)',
    kind: 'media',
    driverKind: 'builtin',
    binaryNames: ['mmx'],
    defaultInstallDirs: DEFAULT_INSTALL_DIRS,
    manualInstall: {
      commands: {
        darwin: ['npm i -g mmx-cli'],
        linux: ['npm i -g mmx-cli'],
        win32: ['npm i -g mmx-cli']
      },
      documentationUrl: 'https://github.com/MiniMax-AI/cli'
    },
    version: { args: ['--version'] },
    auth: {
      methods: ['credentials', 'browser'],
      documentationUrl: 'https://github.com/MiniMax-AI/cli'
    },
    supportsManagedRuntime: false
  }
} as const satisfies Record<RuntimeCliId, RuntimeCliDescriptor>)

export const RUNTIME_CLI_IDS: readonly RuntimeCliId[] = Object.freeze(
  Object.keys(RUNTIME_CLI_DESCRIPTORS) as RuntimeCliId[]
)

export function getRuntimeCliDescriptor(id: RuntimeCliId): RuntimeCliDescriptor {
  return RUNTIME_CLI_DESCRIPTORS[id]
}
