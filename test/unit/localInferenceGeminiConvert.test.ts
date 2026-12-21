import { describe, expect, it } from 'vitest';
import {
  geminiToOllama,
  ollamaLineToGemini,
  type OllamaTarget,
} from '../../src/localInference/geminiConvert';

const TARGET: OllamaTarget = { modelId: 'qwen3:8b', contextTokens: 32_768, acceptsImages: false };

function convert(body: unknown, target: OllamaTarget = TARGET) {
  const result = geminiToOllama(body, target);
  if (!result.ok) {
    throw new Error(`refused: ${result.message}`);
  }
  return result.request;
}

function refusal(body: unknown, target: OllamaTarget = TARGET): string {
  const result = geminiToOllama(body, target);
  if (result.ok) {
    throw new Error('converted unexpectedly');
  }
  return result.message;
}

describe('geminiToOllama', () => {
  it('system・user・modelの文を、system・user・assistantのメッセージへ順に変える', () => {
    const request = convert({
      systemInstruction: { parts: [{ text: 'You are ' }, { text: 'helpful.' }] },
      contents: [
        { role: 'user', parts: [{ text: 'Hi' }] },
        { role: 'model', parts: [{ text: 'Hello' }] },
        { role: 'user', parts: [{ text: 'Bye' }] },
      ],
    });
    expect(request.messages).toEqual([
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello' },
      { role: 'user', content: 'Bye' },
    ]);
  });

  it('会話で選んだモデルと文脈長を必ず指定し、切り詰めと前半の破棄を止める', () => {
    const request = convert({ contents: [{ role: 'user', parts: [{ text: 'x' }] }] });
    expect(request).toMatchObject({
      model: 'qwen3:8b',
      stream: true,
      truncate: false,
      shift: false,
      options: { num_ctx: 32_768 },
    });
  });

  it('生成の設定を、Ollamaのoptionsの名前へ写し、思考の量の指定は読み捨てる', () => {
    const request = convert({
      contents: [],
      generationConfig: {
        temperature: 0.2,
        topP: 0.9,
        topK: 40,
        seed: 7,
        maxOutputTokens: 65_535,
        stopSequences: ['END'],
        thinkingConfig: { includeThoughts: true, thinkingBudget: 1024 },
      },
    });
    expect(request.options).toEqual({
      temperature: 0.2,
      top_p: 0.9,
      top_k: 40,
      seed: 7,
      num_predict: 65_535,
      stop: ['END'],
      num_ctx: 32_768,
    });
  });

  it('関数の宣言をtoolsへ、parametersJsonSchemaはそのまま、parametersは型名を小文字にして渡す', () => {
    const request = convert({
      contents: [],
      tools: [
        {
          functionDeclarations: [
            {
              name: 'run_command',
              description: 'Run a command',
              parametersJsonSchema: {
                type: 'object',
                properties: { CommandLine: { type: 'string' } },
              },
            },
            {
              name: 'legacy',
              description: 'old style',
              parameters: { type: 'OBJECT', properties: { n: { type: 'INTEGER' } } },
            },
          ],
        },
      ],
    });
    expect(request.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'run_command',
          description: 'Run a command',
          parameters: { type: 'object', properties: { CommandLine: { type: 'string' } } },
        },
      },
      {
        type: 'function',
        function: {
          name: 'legacy',
          description: 'old style',
          parameters: { type: 'object', properties: { n: { type: 'integer' } } },
        },
      },
    ]);
  });

  it('関数の呼び出しと結果を、tool_callsとrole toolのメッセージへ、部品の順を保って変える', () => {
    const request = convert({
      contents: [
        { role: 'user', parts: [{ text: 'make a file' }] },
        {
          role: 'model',
          parts: [
            { text: 'ok', thoughtSignature: 'sig' },
            { functionCall: { id: 'c1', name: 'write_file', args: { Path: 'a.txt' } } },
          ],
        },
        // agy 1.6.1は関数の結果をrole modelの部品として送った（実測）
        {
          role: 'model',
          parts: [
            { functionResponse: { id: 'c1', name: 'write_file', response: { output: 'done' } } },
          ],
        },
      ],
    });
    expect(request.messages).toEqual([
      { role: 'user', content: 'make a file' },
      {
        role: 'assistant',
        content: 'ok',
        tool_calls: [{ function: { name: 'write_file', arguments: { Path: 'a.txt' } } }],
      },
      { role: 'tool', tool_name: 'write_file', content: '{"output":"done"}' },
    ]);
  });

  it('思考の部分は送らない', () => {
    const request = convert({
      contents: [
        {
          role: 'model',
          parts: [{ text: 'secret reasoning', thought: true }, { text: 'answer' }],
        },
      ],
    });
    expect(request.messages).toEqual([{ role: 'assistant', content: 'answer' }]);
  });

  it('画像は、画像に対応するモデルならimagesへ渡す', () => {
    const request = convert(
      {
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'what is this' },
              { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
            ],
          },
        ],
      },
      { ...TARGET, acceptsImages: true },
    );
    expect(request.messages).toEqual([{ role: 'user', content: 'what is this', images: ['AAAA'] }]);
  });

  it('画像に対応しないモデルへの画像は断る', () => {
    expect(
      refusal({
        contents: [
          { role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }] },
        ],
      }),
    ).toContain('画像に対応していません');
  });

  it('画像以外の添付は、画像に対応するモデルでも断る', () => {
    expect(
      refusal(
        {
          contents: [
            {
              role: 'user',
              parts: [{ inlineData: { mimeType: 'application/pdf', data: 'AAAA' } }],
            },
          ],
        },
        { ...TARGET, acceptsImages: true },
      ),
    ).toContain('application/pdf');
  });

  it.each<[string, unknown, string]>([
    ['関数以外のツール', { contents: [], tools: [{ googleSearch: {} }] }, 'googleSearch'],
    [
      '知らない部品',
      { contents: [{ role: 'user', parts: [{ fileData: { fileUri: 'gs://x' } }] }] },
      'fileData',
    ],
    [
      'コードの実行の部品',
      { contents: [{ role: 'model', parts: [{ executableCode: { code: 'print(1)' } }] }] },
      'executableCode',
    ],
    ['知らない要求の項目', { contents: [], cachedContent: 'cachedContents/1' }, 'cachedContent'],
    [
      '知らない生成の設定',
      { contents: [], generationConfig: { responseMimeType: 'application/json' } },
      'responseMimeType',
    ],
    [
      '関数の呼び出しを強いる指定',
      { contents: [], toolConfig: { functionCallingConfig: { mode: 'ANY' } } },
      'ANY',
    ],
    [
      '画像などを含む関数の結果',
      {
        contents: [
          {
            role: 'user',
            parts: [{ functionResponse: { name: 'f', response: {}, parts: [{ inlineData: {} }] } }],
          },
        ],
      },
      'parts',
    ],
  ])('%sは、黙って落とさず項目名を示して断る', (_label, body, name) => {
    expect(refusal(body)).toContain(name);
  });

  it('関数の呼び出しの既定（AUTO）と安全の設定は受ける', () => {
    expect(
      geminiToOllama(
        {
          contents: [],
          toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
          safetySettings: [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' }],
        },
        TARGET,
      ).ok,
    ).toBe(true);
  });

  it('本文がオブジェクトでなければ断る', () => {
    expect(geminiToOllama('text', TARGET).ok).toBe(false);
    expect(geminiToOllama({ contents: 'x' }, TARGET).ok).toBe(false);
  });
});

describe('ollamaLineToGemini', () => {
  const ids = (): (() => string) => {
    let n = 0;
    return () => `id-${++n}`;
  };

  it('途中の文を、Gemini形式の部品にして返す', () => {
    const result = ollamaLineToGemini(
      JSON.stringify({ message: { role: 'assistant', content: 'Hel' }, done: false }),
      'qwen3:8b',
      ids(),
    );
    expect(result).toEqual({
      kind: 'chunk',
      isDone: false,
      chunk: {
        candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hel' }] } }],
        modelVersion: 'qwen3:8b',
      },
    });
  });

  it('思考はthoughtの印を付けた部品にする', () => {
    const result = ollamaLineToGemini(
      JSON.stringify({ message: { role: 'assistant', content: '', thinking: 'hmm' }, done: false }),
      'm',
      ids(),
    );
    expect(result.kind === 'chunk' && result.chunk.candidates[0]?.content.parts).toEqual([
      { text: 'hmm', thought: true },
    ]);
  });

  it('関数の呼び出しには、呼び出しごとに別のidを付ける', () => {
    const result = ollamaLineToGemini(
      JSON.stringify({
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            { function: { name: 'a', arguments: { x: 1 } } },
            { function: { name: 'b', arguments: '{"y":2}' } },
          ],
        },
        done: false,
      }),
      'm',
      ids(),
    );
    expect(result.kind === 'chunk' && result.chunk.candidates[0]?.content.parts).toEqual([
      { functionCall: { id: 'id-1', name: 'a', args: { x: 1 } } },
      { functionCall: { id: 'id-2', name: 'b', args: { y: 2 } } },
    ]);
  });

  it.each<[string, string, number, number, number]>([
    ['stop', 'STOP', 100, 20, 5],
    ['length', 'MAX_TOKENS', 10, 0, 3],
    ['unload', 'OTHER', 0, 0, 0],
  ])(
    '終わりの行（done_reason=%s）はfinishReason %sと利用量を付ける',
    (reason, finish, prompt, cached, output) => {
      const result = ollamaLineToGemini(
        JSON.stringify({
          message: { role: 'assistant', content: '' },
          done: true,
          done_reason: reason,
          prompt_eval_count: prompt,
          prompt_eval_cached_count: cached,
          eval_count: output,
        }),
        'm',
        ids(),
      );
      expect(result).toEqual({
        kind: 'chunk',
        isDone: true,
        chunk: {
          candidates: [
            {
              index: 0,
              content: { role: 'model', parts: [{ text: '' }] },
              finishReason: finish,
            },
          ],
          modelVersion: 'm',
          usageMetadata: {
            promptTokenCount: prompt,
            candidatesTokenCount: output,
            totalTokenCount: prompt + output,
          },
        },
      });
    },
  );

  it('キャッシュから読んだ量は要求の全量の内数なので、文脈の量へ足さない（Issue #2677）', () => {
    // Ollama 0.34.4で、ツールの呼び出しを含む2回目の要求に実際に返った値
    const result = ollamaLineToGemini(
      JSON.stringify({
        message: { role: 'assistant', content: '' },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 11542,
        prompt_eval_cached_count: 11410,
        eval_count: 645,
      }),
      'm',
      ids(),
    );
    expect(result.kind === 'chunk' && result.chunk.usageMetadata).toEqual({
      promptTokenCount: 11542,
      candidatesTokenCount: 645,
      totalTokenCount: 12187,
    });
  });

  it('要求の全量が無い行は、キャッシュから読んだ量だけを文脈の量にしない', () => {
    const result = ollamaLineToGemini(
      JSON.stringify({
        message: { role: 'assistant', content: '' },
        done: true,
        done_reason: 'stop',
        prompt_eval_cached_count: 500,
        eval_count: 7,
      }),
      'm',
      ids(),
    );
    expect(result.kind === 'chunk' && result.chunk.usageMetadata).toEqual({
      promptTokenCount: 0,
      candidatesTokenCount: 7,
      totalTokenCount: 7,
    });
  });

  it('中身の無い途中の行は読み飛ばす', () => {
    expect(
      ollamaLineToGemini(JSON.stringify({ message: { content: '' }, done: false }), 'm', ids()),
    ).toEqual({ kind: 'skip' });
    expect(ollamaLineToGemini('', 'm', ids())).toEqual({ kind: 'skip' });
  });

  it.each<[string, string]>([
    ['エラーの行', JSON.stringify({ error: 'model runner has unexpectedly stopped' })],
    ['JSONでない行', 'not json'],
    [
      '読めない引数',
      JSON.stringify({
        message: { tool_calls: [{ function: { name: 'a', arguments: '{broken' } }] },
        done: false,
      }),
    ],
    [
      '名前の無い呼び出し',
      JSON.stringify({ message: { tool_calls: [{ function: { arguments: {} } }] }, done: false }),
    ],
  ])('%sは失敗として返す', (_label, line) => {
    expect(ollamaLineToGemini(line, 'm', ids()).kind).toBe('error');
  });
});
