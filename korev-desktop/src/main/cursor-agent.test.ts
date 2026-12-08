import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PLAN_TOOL, type ChatItem } from '../shared/model';
import { parseJsonLine } from './agent-events';
import type { TurnRequest } from './agents';
import {
  createCursorParser,
  cursorArgs,
  parseCursorAccount,
  parseCursorModels,
} from './cursor-agent';

const CWD = '/private/tmp/cursor-rec.10Cz';
const SESSION = '11111111-2222-4333-8444-555555555555';

function feedFixture(name: string) {
  const parser = createCursorParser(CWD);
  const items = new Map<string, ChatItem>();
  const file = path.resolve(__dirname, `../../test-support/${name}.jsonl`);
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const event = parseJsonLine(line);
    for (const item of event ? parser.feed(event) : [])
      items.set(item.id, item);
  }
  return { items: [...items.values()], parser };
}

const REQUEST: TurnRequest = {
  model: '',
  planMode: false,
  readOnly: false,
  noShell: false,
  effort: '',
  fast: false,
  toolApprovals: false,
  korevCli: false,
  resumeId: null,
  fork: false,
  newSessionId: SESSION,
  systemPrompt: '',
  addDirs: [],
};

describe('cursor-agent args', () => {
  it('starts a new session that edits freely', () => {
    expect(cursorArgs(REQUEST)).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--permission-mode',
      'bypassPermissions',
      '--session-id',
      SESSION,
    ]);
  });

  it('resumes or forks a session in plan mode with a model and extra folders', () => {
    const args = cursorArgs({
      ...REQUEST,
      planMode: true,
      model: 'grok-4.7',
      resumeId: 'abc',
      fork: true,
      addDirs: ['/other'],
    });
    expect(args).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--permission-mode',
      'plan',
      '--model',
      'grok-4.7',
      '--add-dir',
      '/other',
      '--resume',
      'abc',
      '--fork-session',
    ]);
  });
});

describe('cursor-agent stream-json parser', () => {
  it('maps thinking, replies, tools and the result from a real run', () => {
    const { items, parser } = feedFixture('cursor-turn');

    expect(items.map((item) => item.kind)).toEqual([
      'thinking',
      'assistant',
      'tool',
      'tool',
      'thinking',
      'tool',
      'tool',
      'thinking',
      'assistant',
      'result',
    ]);
    expect(items.filter((item) => item.kind === 'tool')).toMatchObject([
      {
        name: 'Write',
        summary: 'todo.txt',
        detail: 'buy milk\n',
        failed: false,
      },
      {
        name: 'Bash',
        summary: "printf '\\nworld\\n' >> notes.txt",
        failed: false,
      },
      {
        name: 'Bash',
        summary: 'ls /nonexistent-dir',
        output: 'ls: /nonexistent-dir: No such file or directory\n',
        failed: true,
      },
      {
        name: 'Read',
        summary: 'missing.txt',
        output: 'File not found',
        failed: true,
      },
    ]);
    expect(items.at(-1)).toMatchObject({
      kind: 'result',
      ok: true,
      durationMs: 166301,
    });
    expect(parser.sessionId()).toBe(SESSION);
  });

  it('maps edits, searches and todos from a resumed run', () => {
    const { items } = feedFixture('cursor-resume-turn');

    expect(items).toContainEqual(
      expect.objectContaining({
        name: 'Edit',
        summary: 'notes.txt',
        detail: '- hello\n+ hi',
      }),
    );
    expect(items).toContainEqual(
      expect.objectContaining({
        name: 'Grep',
        output: `${CWD}/todo.txt:1: buy milk`,
      }),
    );
    expect(items).toContainEqual(
      expect.objectContaining({ name: 'Glob', output: 'notes.txt\ntodo.txt' }),
    );
    expect(items).toContainEqual(
      expect.objectContaining({
        kind: 'todos',
        todos: [
          { text: 'a', status: 'pending' },
          { text: 'b', status: 'pending' },
        ],
      }),
    );
  });

  it('shows the plan file from CreatePlan as the plan, without front matter', () => {
    const file = path.join(
      mkdtempSync(path.join(tmpdir(), 'cursor-plan-')),
      'p.plan.md',
    );
    writeFileSync(file, '---\nname: P\n---\n\n# Plan\n\n- Do it.\n');
    const planCall = (planUri: string) => ({
      type: 'tool_call',
      subtype: 'completed',
      call_id: 'call-plan',
      tool_call: {
        function: {
          name: 'CreatePlan',
          arguments: JSON.stringify({ name: 'P', overview: 'Just do it.' }),
          result: { success: { planUri } },
        },
      },
    });

    expect(
      createCursorParser('/work').feed(planCall(pathToFileURL(file).href)),
    ).toMatchObject([
      { kind: 'tool', name: PLAN_TOOL, detail: '# Plan\n\n- Do it.' },
    ]);
    expect(
      createCursorParser('/work').feed(planCall('file:///missing.plan.md')),
    ).toMatchObject([{ kind: 'tool', name: PLAN_TOOL, detail: 'Just do it.' }]);
  });

  it('reports a failed run with its message', () => {
    const parser = createCursorParser('/work');
    expect(
      parser.feed({
        type: 'result',
        subtype: 'error',
        is_error: true,
        result: 'Out of credits',
      }),
    ).toMatchObject([{ kind: 'result', ok: false, text: 'Out of credits' }]);
  });
});

describe('cursor-agent account and models', () => {
  it('reads the signed-in account', () => {
    expect(parseCursorAccount('✓ Logged in as dev@example.com\n')).toEqual({
      method: 'cursor.com',
      email: 'dev@example.com',
      organization: null,
    });
    expect(parseCursorAccount('Not logged in\n')).toBeNull();
  });

  it('lists models without the default alias', () => {
    const stdout = [
      'You are logged in with cursor.com.',
      '',
      'Default model: grok-4.7',
      '',
      'Available models:',
      '  - default',
      '  * grok-4.7 (default)',
      '  - claude-opus-5-5',
    ].join('\n');
    expect(parseCursorModels(stdout)).toEqual([
      { id: 'grok-4.7', label: 'grok-4.7' },
      { id: 'claude-opus-5-5', label: 'claude-opus-5-5' },
    ]);
  });
});
