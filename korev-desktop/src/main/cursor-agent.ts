import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  PLAN_TOOL,
  type AgentAccount,
  type AgentModel,
  type ChatItem,
} from '../shared/model';
import {
  claudeTodos,
  claudeToolDetail,
  claudeToolSummary,
  clip,
  DETAIL_MAX_CHARS,
  num,
  OUTPUT_MAX_CHARS,
  parseJsonLine,
  record,
  str,
  type JsonRecord,
  type TurnParser,
} from './agent-events';
import type { TurnRequest } from './agents';

export const CURSOR_BINARY = 'cursor-agent';

const TODO_TOOL = 'todo_write';
const CREATE_PLAN_TOOL = 'CreatePlan';
const FRONT_MATTER_PATTERN = /^---\n[\s\S]*?\n---\n/;
const SIGNED_IN_PATTERN = /Logged in as (\S+)/;
const MODEL_LINE_PATTERN = /^[-*]\s+(\S+)/;
const DEFAULT_MODEL_ALIAS = 'default';

// Cursor names its tools two ways: `function.name` or a `<kind>ToolCall` key.
const CURSOR_TOOL_NAMES: Record<string, string> = {
  shellToolCall: 'Bash',
  readToolCall: 'Read',
  writeToolCall: 'Write',
  editToolCall: 'Edit',
  grepToolCall: 'Grep',
  globToolCall: 'Glob',
  read: 'Read',
  write: 'Write',
  search_replace: 'Edit',
  edit: 'Edit',
  grep: 'Grep',
  glob: 'Glob',
  run_terminal_cmd: 'Bash',
  web_search: 'WebSearch',
  web_fetch: 'WebFetch',
};

const CLAUDE_INPUT_FIELDS: Record<string, string> = {
  path: 'file_path',
  target_file: 'file_path',
  target_directory: 'pattern',
};

// No --add-dir: cursor-agent refuses folders the user hasn't trusted in Cursor,
// and folders that overlap. With bypassPermissions it reads and writes outside
// the workspace anyway (attachments, the repo's .git for commits).
export function cursorArgs(request: TurnRequest): string[] {
  const readOnly = request.planMode || request.readOnly;
  const session = request.resumeId
    ? [
        '--resume',
        request.resumeId,
        ...(request.fork ? ['--fork-session'] : []),
      ]
    : ['--session-id', request.newSessionId];
  return [
    '-p',
    '--output-format',
    'stream-json',
    '--permission-mode',
    readOnly ? 'plan' : 'bypassPermissions',
    ...(request.model ? ['--model', request.model] : []),
    ...(request.effort ? ['--reasoning-effort', request.effort] : []),
    ...session,
  ];
}

interface CursorTool {
  rawName: string;
  input: JsonRecord;
  result: JsonRecord;
}

function cursorTool(toolCall: JsonRecord): CursorTool {
  const fn = record(toolCall.function);
  if (fn.name) {
    return {
      rawName: str(fn.name),
      input: parseJsonLine(str(fn.arguments)) ?? {},
      result: record(fn.result),
    };
  }
  const key =
    Object.keys(toolCall).find((name) => name.endsWith('ToolCall')) ?? '';
  const call = record(toolCall[key]);
  return {
    rawName: key,
    input: record(call.args),
    result: record(call.result),
  };
}

function claudeShapedInput(input: JsonRecord): JsonRecord {
  return Object.fromEntries(
    Object.entries(input).map(([key, value]) => [
      CLAUDE_INPUT_FIELDS[key] ?? key,
      value,
    ]),
  );
}

function grepOutput(success: JsonRecord): string {
  const files = Array.isArray(success.file_matches) ? success.file_matches : [];
  return files
    .flatMap((file) => {
      const entry = record(file);
      const matches = Array.isArray(entry.matches) ? entry.matches : [];
      return matches.map((match) => {
        const line = record(match);
        return `${str(entry.path)}:${num(line.line_number)}: ${str(line.content)}`;
      });
    })
    .join('\n');
}

function toolOutput(result: JsonRecord): string {
  const outcome = record(result.success ?? result.failure ?? result.error);
  const applied = record(outcome.EditsApplied);
  return (
    [str(outcome.stdout), str(outcome.stderr)].filter(Boolean).join('\n') ||
    str(outcome.errorMessage) ||
    grepOutput(outcome) ||
    str(record(outcome.Content).content) ||
    str(outcome.content) ||
    str(applied.tool_output_for_prompt_concise)
  );
}

// Plan mode ends with CreatePlan, which writes the plan to a markdown file.
function cursorPlan(input: JsonRecord, result: JsonRecord): string {
  const uri = str(record(result.success).planUri);
  try {
    const text = readFileSync(fileURLToPath(uri), 'utf8');
    return text.replace(FRONT_MATTER_PATTERN, '').trim();
  } catch {
    return str(input.overview);
  }
}

function claudeShapedTool(
  rawName: string,
  input: JsonRecord,
  result: JsonRecord,
): { name: string; input: JsonRecord } {
  if (rawName === CREATE_PLAN_TOOL && result.success)
    return { name: PLAN_TOOL, input: { plan: cursorPlan(input, result) } };
  return {
    name: CURSOR_TOOL_NAMES[rawName] ?? rawName,
    input: claudeShapedInput(input),
  };
}

function toolItem(id: string, toolCall: JsonRecord, cwd: string): ChatItem {
  const { rawName, input: rawInput, result } = cursorTool(toolCall);
  if (rawName === TODO_TOOL)
    return { id, kind: 'todos', todos: claudeTodos(rawInput) };
  const { name, input } = claudeShapedTool(rawName, rawInput, result);
  return {
    id,
    kind: 'tool',
    name,
    summary: claudeToolSummary(name, input, cwd),
    detail: clip(claudeToolDetail(name, input), DETAIL_MAX_CHARS),
    output: clip(toolOutput(result), OUTPUT_MAX_CHARS),
    failed: Boolean(result.failure || result.error),
  };
}

function messageText(event: JsonRecord): string {
  const content = record(event.message).content;
  return (Array.isArray(content) ? content : [])
    .map((block) => str(record(block).text))
    .join('');
}

export function createCursorParser(cwd: string): TurnParser {
  let session: string | null = null;
  let thinking = '';
  let thinkingIndex = 0;
  let assistantIndex = 0;

  function onThinking(event: JsonRecord): ChatItem[] {
    if (event.subtype === 'completed') {
      thinking = '';
      thinkingIndex += 1;
      return [];
    }
    thinking += str(event.text);
    return thinking
      ? [{ id: `thinking:${thinkingIndex}`, kind: 'thinking', text: thinking }]
      : [];
  }

  return {
    sessionId: () => session,
    usage: () => null,
    feed(event) {
      session = str(event.session_id) || session;
      switch (event.type) {
        case 'thinking':
          return onThinking(event);
        case 'assistant': {
          const text = messageText(event);
          assistantIndex += 1;
          return text
            ? [{ id: `assistant:${assistantIndex}`, kind: 'assistant', text }]
            : [];
        }
        case 'tool_call':
          return [toolItem(str(event.call_id), record(event.tool_call), cwd)];
        case 'result': {
          const ok = event.is_error !== true;
          return [
            {
              id: `result:${str(event.request_id) || str(event.session_id)}`,
              kind: 'result',
              ok,
              text: ok ? '' : str(event.result) || str(event.subtype),
              durationMs: num(event.duration_ms) || null,
              costUsd: null,
            },
          ];
        }
        default:
          return [];
      }
    },
  };
}

export function parseCursorAccount(stdout: string): AgentAccount | null {
  const email = SIGNED_IN_PATTERN.exec(stdout)?.[1];
  return email ? { method: 'cursor.com', email, organization: null } : null;
}

export function parseCursorModels(stdout: string): AgentModel[] {
  return stdout
    .split('\n')
    .map((line) => MODEL_LINE_PATTERN.exec(line.trim())?.[1])
    .filter((id): id is string => Boolean(id) && id !== DEFAULT_MODEL_ALIAS)
    .map((id) => ({ id, label: id }));
}
