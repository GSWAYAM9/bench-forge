import { GoogleGenAI, ThinkingLevel } from '@google/genai';

const MAX_RETRIES = 1;
const RETRY_DELAYS_MS = [800];

export const GEMINI_MODEL_CHAIN = [
  'gemini-4-hydrogen',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-3.7-flash',
  'gemini-3.1-flash-lite',
] as const;

const PER_MODEL_TIMEOUT_MS = 25000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isGeminiConfigured(): boolean {
  const key = process.env.GEMINI_API_KEY;
  return Boolean(key && key.trim().length > 0 && key !== 'MY_GEMINI_API_KEY');
}

export function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.trim().length === 0 || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error(
      'GEMINI_API_KEY is not configured on the server. Add your Gemini API key in .env to run live Gemini generation.',
    );
  }
  return new GoogleGenAI({
    apiKey: apiKey.trim(),
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export function formatGeminiError(err: unknown): {
  message: string;
  retryable: boolean;
  failover: boolean;
  statusCode: number;
} {
  const raw = err instanceof Error ? err.message : String(err);
  let parsedCode: number | undefined;
  let parsedMessage = raw;
  let parsedStatus = '';

  try {
    const obj = JSON.parse(raw) as { error?: { code?: number; message?: string; status?: string } };
    if (obj?.error) {
      parsedCode = obj.error.code;
      parsedMessage = obj.error.message ?? raw;
      parsedStatus = obj.error.status ?? '';
    }
  } catch {
    // Plain error string
  }

  const lower = `${parsedStatus} ${parsedMessage}`.toLowerCase();
  if (
    err instanceof Error &&
    (err.name === 'TimeoutError' ||
      err.name === 'AbortError' ||
      lower.includes('aborted') ||
      lower.includes('timeout'))
  ) {
    return {
      message: 'Gemini model request timed out; failing over to next available model.',
      retryable: false,
      failover: true,
      statusCode: 504,
    };
  }
  if (parsedCode === 503 || lower.includes('unavailable') || lower.includes('high demand')) {
    return {
      message:
        'Gemini is temporarily experiencing high demand (503). Automatic retries were attempted—please retry in a few seconds.',
      retryable: true,
      failover: true,
      statusCode: 503,
    };
  }
  if (parsedCode === 429 || lower.includes('resource_exhausted') || lower.includes('quota')) {
    return {
      message:
        'Gemini rate limit reached (429). Wait a moment and retry, or check your quota.',
      retryable: false,
      failover: true,
      statusCode: 429,
    };
  }
  if (parsedCode === 404 || lower.includes('not_found')) {
    return {
      message: parsedMessage,
      retryable: false,
      failover: true,
      statusCode: 404,
    };
  }
  if (
    parsedCode === 400 ||
    parsedCode === 403 ||
    lower.includes('api_key_invalid') ||
    lower.includes('permission_denied')
  ) {
    return {
      message:
        'Gemini API authentication failed. Please verify your GEMINI_API_KEY in .env.',
      retryable: false,
      failover: false,
      statusCode: parsedCode ?? 403,
    };
  }
  return {
    message: parsedMessage,
    retryable: parsedCode !== undefined && parsedCode >= 500,
    failover: parsedCode !== undefined && parsedCode >= 500,
    statusCode: parsedCode && parsedCode >= 400 && parsedCode < 600 ? parsedCode : 500,
  };
}

export async function generateStructuredJson(
  ai: GoogleGenAI,
  contents: string,
  systemInstruction: string,
  responseSchema: unknown,
  preferredModel?: string,
): Promise<{ text: string; modelUsed: string }> {
  const orderedModels = preferredModel
    ? [
        preferredModel,
        ...GEMINI_MODEL_CHAIN.filter((m) => m !== preferredModel),
      ]
    : [...GEMINI_MODEL_CHAIN];

  let lastFormatted: ReturnType<typeof formatGeminiError> | null = null;

  for (let i = 0; i < orderedModels.length; i++) {
    const model = orderedModels[i];
    const isLastModel = i === orderedModels.length - 1;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        const config: Record<string, unknown> = {
          systemInstruction,
          responseMimeType: 'application/json',
          responseSchema,
          abortSignal: AbortSignal.timeout(PER_MODEL_TIMEOUT_MS),
        };
        if (model === 'gemini-4-hydrogen') {
          config.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
        }

        const response = await ai.models.generateContent({
          model,
          contents,
          config,
        });
        const text = (response.text ?? '').trim();
        if (!text) {
          throw new Error('Gemini API returned an empty response.');
        }
        return { text, modelUsed: model };
      } catch (err) {
        const formatted = formatGeminiError(err);
        lastFormatted = formatted;
        if (formatted.failover && !isLastModel) {
          break;
        }
        if (formatted.retryable && attempt < MAX_RETRIES) {
          await sleep(RETRY_DELAYS_MS[attempt] ?? 800);
          continue;
        }
        const wrapped = new Error(formatted.message) as Error & { statusCode?: number };
        wrapped.statusCode = formatted.statusCode;
        throw wrapped;
      }
    }
  }

  const fallback = new Error(lastFormatted?.message ?? 'Gemini generation failed') as Error & {
    statusCode?: number;
  };
  fallback.statusCode = lastFormatted?.statusCode ?? 500;
  throw fallback;
}
