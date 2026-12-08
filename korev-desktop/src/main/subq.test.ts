import { describe, expect, it } from 'vitest';
import { subqEnv, type Secrets } from './subq';
import { parseOpencodeModels } from './opencode-agent';

const secrets: Secrets = {
  encrypt: (text) => `sealed:${text}`,
  decrypt: (sealed) => sealed.slice('sealed:'.length),
};

describe('subqEnv', () => {
  it('is empty without a key', () => {
    expect(subqEnv(null, secrets)).toEqual({});
  });

  it('is empty when the key cannot be decrypted', () => {
    const broken: Secrets = {
      ...secrets,
      decrypt: () => {
        throw new Error('keychain locked');
      },
    };
    expect(subqEnv('sealed:x', broken)).toEqual({});
  });

  it('gives opencode the key and the SubQ provider', () => {
    const env = subqEnv('sealed:sk-1', secrets);
    expect(env.SUBQ_API_KEY).toBe('sk-1');
    const subq = JSON.parse(env.OPENCODE_CONFIG_CONTENT).provider.subq;
    expect(subq.options).toEqual({
      baseURL: 'https://api.subq.ai/v1',
      apiKey: 'sk-1',
    });
    expect(Object.keys(subq.models)).toEqual([
      'subq-savant-latest',
      'subq-snap-1.3',
    ]);
  });
});

describe('parseOpencodeModels', () => {
  it('labels SubQ models and leaves the rest as ids', () => {
    expect(
      parseOpencodeModels(
        'anthropic/claude-sonnet-4\nsubq/subq-savant-latest\nsubq/subq-snap-1.3\n',
      ),
    ).toEqual([
      { id: 'anthropic/claude-sonnet-4', label: 'anthropic/claude-sonnet-4' },
      { id: 'subq/subq-savant-latest', label: 'SubQ Savant' },
      { id: 'subq/subq-snap-1.3', label: 'SubQ Snap' },
    ]);
  });
});
