import { config } from '../config';

export type LlmFn = (system: string, user: string) => Promise<unknown | null>;

export const llmEnabled = () => Boolean(config.llm.apiKey);

/**
 * Call an OpenAI-compatible chat completions endpoint and parse a JSON object
 * out of the reply. Works with Gemini (default base URL), Groq, OpenRouter,
 * OpenAI... Returns null on any failure so callers fall back to heuristics:
 * the AI features never hard-fail because of the model.
 */
export const callLlmJson: LlmFn = async (system, user) => {
  if (!config.llm.apiKey) return null;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), config.llm.timeoutMs);
  try {
    let extra: Record<string, unknown> = {};
    try {
      extra = process.env.LLM_EXTRA_BODY ? JSON.parse(process.env.LLM_EXTRA_BODY) : {};
    } catch {}
    const res = await fetch(`${config.llm.baseUrl}/chat/completions`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.llm.apiKey}` },
      body: JSON.stringify({
        model: config.llm.model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: system + '\nRespond with a single JSON object only. No markdown, no prose.' },
          { role: 'user', content: user },
        ],
        ...extra,
      }),
    });
    if (!res.ok) {
      console.warn('[llm] HTTP', res.status, (await res.text()).slice(0, 300));
      return null;
    }
    const body: any = await res.json();
    const content: string = body?.choices?.[0]?.message?.content ?? '';
    return parseJsonLoose(content);
  } catch (e: any) {
    console.warn('[llm] failed:', e?.message ?? e);
    return null;
  } finally {
    clearTimeout(t);
  }
};

export function parseJsonLoose(text: string): unknown | null {
  if (!text) return null;
  const cleaned = text.replace(/```(?:json)?/gi, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {}
  const a = cleaned.indexOf('{');
  const b = cleaned.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try {
      return JSON.parse(cleaned.slice(a, b + 1));
    } catch {}
  }
  return null;
}
