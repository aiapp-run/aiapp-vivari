import { parseConsoleLimit, parseRunCommandPayload, parseSyncFilesPayload } from './boundary.ts';
import { hasForbiddenOwnKeys, isPlainRecord, MAX_SYNC_DELETE_PATHS, MAX_SYNC_FILES, type VivariConsoleEntry, type VivariPreviewStatus, type VivariRunCommandResult, type VivariSyncFileEntry } from './protocol.ts';

export const VIVARI_SYNC_WORKSPACE_TOOL_NAME = 'vivari_sync_workspace';
export const VIVARI_RUN_COMMAND_TOOL_NAME = 'vivari_run_command';
export const VIVARI_PREVIEW_STATUS_TOOL_NAME = 'vivari_preview_status';
export const VIVARI_READ_CONSOLE_TOOL_NAME = 'vivari_read_console';

export interface VivariDshToolOutputBlock {
  readonly type: string;
  readonly text: string;
}

export interface VivariDshToolOutput {
  readonly schema: Readonly<Record<string, unknown>>;
  render(args: unknown, value: unknown): readonly VivariDshToolOutputBlock[];
}

export interface VivariDshToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly output: VivariDshToolOutput;
  readonly execute: (input: unknown) => Promise<unknown>;
}

export const createVivariJsonTextOutput = (): VivariDshToolOutput => ({
  schema: { type: 'object' },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
});

export interface VivariDshToolRegistry {
  register(tool: VivariDshToolDefinition): () => void;
}

export interface VivariRuntimeBridge {
  syncFiles(files: readonly VivariSyncFileEntry[], deletePaths: readonly string[]): Promise<readonly string[]>;
  runCommand(command: string, args: readonly string[], timeoutMs: number): Promise<VivariRunCommandResult>;
  previewStatus(): Promise<VivariPreviewStatus>;
  readConsole(limit?: number): Promise<readonly VivariConsoleEntry[]>;
}

// Tool errors are our own fixed strings; anything bubbling up from the
// runtime or the filesystem is collapsed to a generic marker so raw paths,
// stack traces, or provider internals never reach the model or the chat.
export function redactVivariToolError(toolName: string, error: unknown): string {
  if (error instanceof Error && error.message.startsWith(`${toolName}:`)) {
    return error.message.slice(0, 256);
  }
  return `${toolName}: operation_failed`;
}

export const DEFAULT_RUN_COMMAND_TIMEOUT_MS = 30_000;

function toolInputRecord(toolName: string, input: unknown): Record<string, unknown> {
  if (input === undefined) return {};
  if (!isPlainRecord(input) || hasForbiddenOwnKeys(input)) {
    throw new Error(`${toolName}: input must be a plain object without prototype keys`);
  }
  return input;
}

function parseSyncToolInput(input: unknown): { readonly files: readonly VivariSyncFileEntry[]; readonly deletePaths: readonly string[] } {
  const record = toolInputRecord(VIVARI_SYNC_WORKSPACE_TOOL_NAME, input);
  const parsed = parseSyncFilesPayload({
    requestId: 'tool-sync',
    files: record['files'] ?? [],
    deletePaths: record['deletePaths'] ?? [],
  });
  if (!parsed.ok) throw new Error(`${VIVARI_SYNC_WORKSPACE_TOOL_NAME}: ${parsed.reason}`);
  return { files: parsed.value.files, deletePaths: parsed.value.deletePaths };
}

function parseRunToolInput(input: unknown): { readonly command: string; readonly args: readonly string[]; readonly timeoutMs: number } {
  const record = toolInputRecord(VIVARI_RUN_COMMAND_TOOL_NAME, input);
  const parsed = parseRunCommandPayload({
    requestId: 'tool-run',
    command: record['command'],
    args: Array.isArray(record['args']) ? record['args'] : [],
    timeoutMs: record['timeoutMs'] ?? DEFAULT_RUN_COMMAND_TIMEOUT_MS,
  });
  if (!parsed.ok) throw new Error(`${VIVARI_RUN_COMMAND_TOOL_NAME}: ${parsed.reason}`);
  return { command: parsed.value.command, args: parsed.value.args, timeoutMs: parsed.value.timeoutMs };
}

export interface VivariToolRegistrationOptions {
  readonly supportsRunCommand?: boolean;
}

export function createVivariToolDefinitions(
  bridge: VivariRuntimeBridge,
  options: VivariToolRegistrationOptions = {},
): readonly VivariDshToolDefinition[] {
  const defs: VivariDshToolDefinition[] = [
    {
      name: VIVARI_SYNC_WORKSPACE_TOOL_NAME,
      description: 'Sync text files into the Vivari workspace and delete stale paths.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          files: {
            type: 'array',
            maxItems: MAX_SYNC_FILES,
            items: {
              type: 'object',
              required: ['path', 'content'],
              properties: {
                path: { type: 'string', description: 'Workspace-relative safe path (no dotfiles, no traversal).' },
                content: { type: 'string' },
              },
            },
          },
          deletePaths: { type: 'array', maxItems: MAX_SYNC_DELETE_PATHS, items: { type: 'string' } },
        },
      },
      output: createVivariJsonTextOutput(),
      execute: async (input: unknown) => {
        const parsed = parseSyncToolInput(input);
        try {
          const applied = await bridge.syncFiles(parsed.files, parsed.deletePaths);
          return { ok: true, appliedPaths: applied };
        } catch (error) {
          return { ok: false, error: redactVivariToolError(VIVARI_SYNC_WORKSPACE_TOOL_NAME, error) };
        }
      },
    },
  ];
  if (options.supportsRunCommand !== false) {
    defs.push({
      name: VIVARI_RUN_COMMAND_TOOL_NAME,
      description: 'Run a bounded command inside the Vivari workspace with a timeout and a 64 KiB output cap.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['command'],
        properties: {
          command: { type: 'string', maxLength: 128 },
          args: { type: 'array', maxItems: 32, items: { type: 'string' } },
          timeoutMs: { type: 'integer', minimum: 1000, maximum: 120_000 },
        },
      },
      output: createVivariJsonTextOutput(),
      execute: async (input: unknown) => {
        const parsed = parseRunToolInput(input);
        try {
          const result = await bridge.runCommand(parsed.command, parsed.args, parsed.timeoutMs);
          return { ok: true, result };
        } catch (error) {
          return { ok: false, error: redactVivariToolError(VIVARI_RUN_COMMAND_TOOL_NAME, error) };
        }
      },
    });
  }
  defs.push(
    {
      name: VIVARI_PREVIEW_STATUS_TOOL_NAME,
      description: 'Read the current Vivari preview state and URL.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: createVivariJsonTextOutput(),
      execute: async () => {
        try {
          return { ok: true, preview: await bridge.previewStatus() };
        } catch (error) {
          return { ok: false, error: redactVivariToolError(VIVARI_PREVIEW_STATUS_TOOL_NAME, error) };
        }
      },
    },
    {
      name: VIVARI_READ_CONSOLE_TOOL_NAME,
      description: 'Read recent Vivari preview console entries.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 500 },
        },
      },
      output: createVivariJsonTextOutput(),
      execute: async (input: unknown) => {
        const record = toolInputRecord(VIVARI_READ_CONSOLE_TOOL_NAME, input);
        const parsed = parseConsoleLimit(record['limit']);
        if (!parsed.ok) throw new Error(`${VIVARI_READ_CONSOLE_TOOL_NAME}: ${parsed.reason}`);
        try {
          const entries = await bridge.readConsole(parsed.value);
          return { ok: true, entries };
        } catch (error) {
          return { ok: false, error: redactVivariToolError(VIVARI_READ_CONSOLE_TOOL_NAME, error) };
        }
      },
    },
  );
  return defs;
}

export function registerVivariTools(
  ctx: { readonly tools: VivariDshToolRegistry },
  bridge: VivariRuntimeBridge,
  options?: VivariToolRegistrationOptions,
): () => void {
  const disposers = createVivariToolDefinitions(bridge, options).map((tool) => ctx.tools.register(tool));
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (const dispose of disposers) dispose();
  };
}
