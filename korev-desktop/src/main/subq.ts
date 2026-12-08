export interface Secrets {
  encrypt(text: string): string;
  decrypt(encrypted: string): string;
}

export const SUBQ_MODEL_LABELS: Record<string, string> = {
  'subq/subq-savant-latest': 'SubQ Savant',
  'subq/subq-savant-1.4': 'SubQ Savant 1.4',
  'subq/subq-snap-1.3': 'SubQ Snap',
};

function subqConfig(apiKey: string): string {
  return JSON.stringify({
    provider: {
      subq: {
        npm: '@ai-sdk/openai-compatible',
        name: 'SubQ',
        // ponytail: the key goes inline rather than via {env:SUBQ_API_KEY},
        // so it works even if opencode skips substitution on inline config.
        options: { baseURL: 'https://api.subq.ai/v1', apiKey },
        models: {
          'subq-savant-latest': { name: 'SubQ Savant' },
          'subq-snap-1.3': { name: 'SubQ Snap' },
        },
      },
    },
  });
}

export function subqEnv(
  encryptedKey: string | null | undefined,
  secrets: Secrets,
): Record<string, string> {
  if (!encryptedKey) return {};
  let key: string;
  try {
    key = secrets.decrypt(encryptedKey);
  } catch {
    return {};
  }
  return {
    SUBQ_API_KEY: key,
    OPENCODE_CONFIG_CONTENT: subqConfig(key),
  };
}
