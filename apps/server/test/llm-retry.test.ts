import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config';
import { callLlmJson } from '../src/ai/llm';

const reply = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });

describe('LLM client retry', () => {
  const key = config.llm.apiKey;
  afterEach(() => { vi.unstubAllGlobals(); config.llm.apiKey = key; });

  it('retries once after a 429 and returns the second answer', async () => {
    config.llm.apiKey = 'test';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(reply('{"ok":1}'));
    vi.stubGlobal('fetch', fetchMock);
    expect(await callLlmJson('s', 'u')).toEqual({ ok: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry a 400 and gives up after two failures', async () => {
    config.llm.apiKey = 'test';
    const bad = vi.fn().mockResolvedValue(new Response('bad request', { status: 400 }));
    vi.stubGlobal('fetch', bad);
    expect(await callLlmJson('s', 'u')).toBeNull();
    expect(bad).toHaveBeenCalledTimes(1);

    const down = vi.fn().mockImplementation(async () => new Response('unavailable', { status: 503 }));
    vi.stubGlobal('fetch', down);
    expect(await callLlmJson('s', 'u')).toBeNull();
    expect(down).toHaveBeenCalledTimes(2);
  });
});
