import pino from 'pino';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { migratedDatabasePerTest } from '@/test/db';
import type { LlmCall } from '../ai/llm-calls.ts';
import type { EstimateMeal, MealEstimateResult } from '../ai/meal-estimator.ts';
import { insertFood } from '../db/foods.ts';
import {
  type MealDraft,
  type MealEstimate,
  maxMealPhotos,
} from '../domain/diary/meal-estimate.ts';
import { maxPhotoBytes } from '../photo-upload.ts';
import {
  keepAliveMs,
  maxMealEstimateBytes,
  mealEstimateRoute,
  mealEstimateRunRoute,
} from './route.ts';
import { type MealEstimateRuns, mealEstimateRuns } from './runs.ts';

const signedInHeader = 'x-test-user';

const database = migratedDatabasePerTest();

const clock = {
  now: () => '2026-10-20T12:00:00.000Z',
  nextId: () => 'oats',
};

beforeEach(async () => {
  await database()
    .insertInto('users')
    .values(
      ['user-1', 'user-2'].map((id) => ({
        id,
        name: id,
        email: `${id}@example.test`,
      })),
    )
    .execute();
  await insertFood(
    database(),
    {
      source: 'user',
      owner_user_id: 'user-1',
      barcode: null,
      name: 'Rolled oats',
      brand: null,
      quantity_label: null,
      nutrients: { energy_kcal: 370, protein: 13, carbohydrate: 60, fat: 7 },
      portions: [],
    },
    clock,
  );
});

const jpeg = (size = 64) => {
  const bytes = new Uint8Array(size);
  bytes.set([0xff, 0xd8, 0xff, 0xe0]);
  return bytes;
};

const webp = (size = 64) => {
  const bytes = new Uint8Array(size);
  bytes.set([...new TextEncoder().encode('RIFF'), 0, 0, 0, 0]);
  bytes.set(new TextEncoder().encode('WEBPVP8 '), 8);
  return bytes;
};

const png = () =>
  new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

const estimate: MealEstimate = {
  items: [
    {
      kind: 'food',
      name: 'Oats',
      grams: 50,
      confidence: 0.9,
      note: null,
      foodId: 'oats',
      portion: null,
    },
  ],
  notes: ['The milk could be oat milk'],
};

const modelCall: LlmCall = {
  runId: 'run-1',
  purpose: 'meal-estimate',
  step: 0,
  provider: 'openai.responses',
  model: 'gpt-5.4-mini',
  inputTokens: 1000,
  cachedInputTokens: 0,
  outputTokens: 500,
  reasoningTokens: 100,
  costUsd: 0.003,
  finishReason: 'tool-calls',
  response: null,
  reasoning: 'Porridge.',
  toolCalls: [
    {
      toolName: 'searchFoods',
      input: { query: 'oats' },
      output: { foods: [] },
    },
  ],
  error: null,
  durationMs: 1200,
};

const estimates =
  (result: MealEstimateResult): EstimateMeal =>
  async () =>
    result;

const resolveCaller = async (headers: Headers) => {
  const userId = headers.get(signedInHeader);
  return userId === null ? null : { userId };
};

const route = (
  estimateMeal: EstimateMeal | null = estimates({ estimated: true, estimate }),
  runs: MealEstimateRuns = mealEstimateRuns({ newId: () => 'run-1' }),
) => {
  const logger = pino({ enabled: false });
  const warn = vi.spyOn(logger, 'warn');
  return {
    warn,
    runs,
    handle: mealEstimateRoute({
      estimateMeal,
      db: database(),
      logger,
      resolveCaller,
      runs,
    }),
    follow: (runId: string, after = 0, userId: string | null = 'user-1') =>
      mealEstimateRunRoute({ resolveCaller, runs })(
        new Request(
          `http://localhost/api/meal-estimate/${runId}?after=${after}`,
          { headers: userId === null ? {} : { [signedInHeader]: userId } },
        ),
        runId,
      ),
  };
};

const linesOf = async (response: Response) =>
  (await response.text())
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));

const answerOf = async (response: Response) => (await linesOf(response)).at(-1);

type Fields = {
  photos?: Uint8Array[];
  description?: string;
  previous?: string;
};

const formOf = ({ photos = [jpeg()], description, previous }: Fields) => {
  const form = new FormData();
  for (const [index, photo] of photos.entries()) {
    form.append(
      'photos',
      new Blob([photo.slice()], { type: 'image/jpeg' }),
      `photo-${index}.jpg`,
    );
  }
  if (description !== undefined) {
    form.append('description', description);
  }
  if (previous !== undefined) {
    form.append('previous', previous);
  }
  return form;
};

const post = (fields: Fields = {}, userId: string | null = 'user-1') =>
  new Request('http://localhost/api/meal-estimate', {
    method: 'POST',
    body: formOf(fields),
    headers: userId === null ? {} : { [signedInHeader]: userId },
  });

const draft: MealDraft = {
  items: [
    {
      kind: 'food',
      name: 'Rolled oats',
      grams: 50,
      confidence: 0.9,
      unsure: false,
      note: null,
      nutrients: { energy_kcal: 185, protein: 6.5, carbohydrate: 30, fat: 3.5 },
      foodId: 'oats',
      portionLabel: '1 g',
      quantity: 50,
    },
  ],
  totals: { energy_kcal: 185, protein: 6.5, carbohydrate: 30, fat: 3.5 },
  notes: [],
};

describe('the meal estimate route', () => {
  it('answers 401 without a session, before estimating anything', async () => {
    const estimateMeal = vi.fn(estimates({ estimated: true, estimate }));

    const response = await route(estimateMeal).handle(post({}, null));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'UNAUTHORIZED' });
    expect(estimateMeal).not.toHaveBeenCalled();
  });

  it('answers 503 while the estimator is off', async () => {
    const response = await route(null).handle(post());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'MEAL_ESTIMATES_OFF' });
  });

  it("answers the estimate as a draft resolved against the caller's foods", async () => {
    const estimateMeal = vi.fn(estimates({ estimated: true, estimate }));
    const photos = [jpeg(), webp()];

    const response = await route(estimateMeal).handle(
      post({ photos, description: '  Porridge  ' }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe(
      'no-store, no-transform',
    );
    expect(response.headers.get('content-type')).toBe('application/x-ndjson');
    const { draft: answered } = await answerOf(response);
    expect(answered).toMatchObject({
      items: [
        {
          kind: 'food',
          name: 'Rolled oats',
          grams: 50,
          foodId: 'oats',
          portionLabel: '1 g',
          quantity: 50,
          unsure: false,
        },
      ],
      notes: ['The milk could be oat milk'],
    });
    expect(answered.totals.energy_kcal).toBeCloseTo(185);
    expect(answered.totals.protein).toBeCloseTo(6.5);
    expect(estimateMeal).toHaveBeenCalledWith({
      photos,
      description: 'Porridge',
      foods: expect.objectContaining({
        searchFoods: expect.any(Function),
        getFood: expect.any(Function),
        resolveMatches: expect.any(Function),
      }),
      onProgress: expect.any(Function),
      recordCall: expect.any(Function),
    });
  });

  it("records the estimator's model calls as the caller's", async () => {
    const response = await route(async ({ recordCall }) => {
      await recordCall?.(modelCall);
      return { estimated: true, estimate };
    }).handle(post());
    await response.text();

    expect(
      await database().selectFrom('llm_calls').selectAll().execute(),
    ).toMatchObject([
      {
        run_id: 'run-1',
        user_id: 'user-1',
        purpose: 'meal-estimate',
        input_tokens: 1000,
        cost_usd: 0.003,
        tool_calls: JSON.stringify(modelCall.toolCalls),
      },
    ]);
  });

  it("leaves another user's food unresolved", async () => {
    const response = await route().handle(post({}, 'user-2'));

    expect(await answerOf(response)).toMatchObject({
      draft: {
        items: [
          { kind: 'guess', name: 'Oats', unresolved: true, nutrients: {} },
        ],
        totals: {},
      },
    });
  });

  it('streams the run, then a line for each thing the estimator does before the draft', async () => {
    const response = await route(async ({ onProgress }) => {
      onProgress?.({ kind: 'thinking', text: 'Porridge.' });
      onProgress?.({ kind: 'searching', query: 'oats' });
      return { estimated: true, estimate };
    }).handle(post());

    expect(await linesOf(response)).toMatchObject([
      { run: 'run-1' },
      { progress: { kind: 'thinking', text: 'Porridge.' } },
      { progress: { kind: 'searching', query: 'oats' } },
      { draft: { items: [{ name: 'Rolled oats' }] } },
    ]);
  });

  it("gives the estimator the caller's foods", async () => {
    const estimateMeal = vi.fn(estimates({ estimated: true, estimate }));

    await route(estimateMeal).handle(post());

    const { foods } = estimateMeal.mock.calls[0]?.[0] ?? {};
    expect(await foods?.getFood('oats')).toMatchObject({ name: 'Rolled oats' });
  });

  it('sends a previous round to the estimator', async () => {
    const estimateMeal = vi.fn(estimates({ estimated: true, estimate }));

    const response = await route(estimateMeal).handle(
      post({
        previous: JSON.stringify({ draft, feedback: 'It was 80 g of oats' }),
      }),
    );

    expect(response.status).toBe(200);
    expect(estimateMeal).toHaveBeenCalledWith(
      expect.objectContaining({
        description: null,
        previous: { draft, feedback: 'It was 80 g of oats' },
      }),
    );
  });

  it.each([
    ['no photos', { photos: [] }],
    [
      'too many photos',
      { photos: Array.from({ length: maxMealPhotos + 1 }, () => jpeg()) },
    ],
    ['a description over 500 characters', { description: 'a'.repeat(501) }],
    ['a previous round that is not JSON', { previous: '{draft' }],
    [
      'a previous round without feedback',
      { previous: JSON.stringify({ draft, feedback: ' ' }) },
    ],
    [
      'a previous round with a malformed draft',
      { previous: JSON.stringify({ draft: { items: 1 }, feedback: 'More' }) },
    ],
  ])('answers 400 for %s, without estimating', async (_, fields) => {
    const estimateMeal = vi.fn(estimates({ estimated: true, estimate }));

    const response = await route(estimateMeal).handle(post(fields));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'INVALID_REQUEST' });
    expect(estimateMeal).not.toHaveBeenCalled();
  });

  it('answers 400 for a body that is not a form', async () => {
    const response = await route().handle(
      new Request('http://localhost/api/meal-estimate', {
        method: 'POST',
        body: jpeg(),
        headers: { [signedInHeader]: 'user-1', 'content-type': 'image/jpeg' },
      }),
    );

    expect(response.status).toBe(400);
  });

  it('answers 400 for photos sent as text', async () => {
    const form = new FormData();
    form.append('photos', 'not a photo');

    const response = await route().handle(
      new Request('http://localhost/api/meal-estimate', {
        method: 'POST',
        body: form,
        headers: { [signedInHeader]: 'user-1' },
      }),
    );

    expect(response.status).toBe(400);
  });

  it('answers 413 for a photo over 8 MB, without estimating', async () => {
    const estimateMeal = vi.fn(estimates({ estimated: true, estimate }));

    const response = await route(estimateMeal).handle(
      post({ photos: [jpeg(), jpeg(maxPhotoBytes + 1)] }),
    );

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'PHOTO_TOO_LARGE' });
    expect(estimateMeal).not.toHaveBeenCalled();
  });

  it('answers 413 for a body declared over the limit, before reading it', async () => {
    const request = post();
    request.headers.set('content-length', String(maxMealEstimateBytes + 1));

    const response = await route().handle(request);

    expect(response.status).toBe(413);
  });

  it('answers 415 for a PNG among the photos, without estimating', async () => {
    const estimateMeal = vi.fn(estimates({ estimated: true, estimate }));

    const response = await route(estimateMeal).handle(
      post({ photos: [jpeg(), png()] }),
    );

    expect(response.status).toBe(415);
    expect(await response.json()).toEqual({ error: 'UNSUPPORTED_PHOTO' });
    expect(estimateMeal).not.toHaveBeenCalled();
  });

  it.each(['unreadable', 'rejected', 'rate-limited', 'unavailable'] as const)(
    'streams %s as the error of a 200, logged without the photos',
    async (failure) => {
      const { handle, warn } = route(
        estimates({ estimated: false, failure, message: 'It failed' }),
      );

      const response = await handle(post());

      expect(response.status).toBe(200);
      expect(await answerOf(response)).toEqual({ error: failure });
      expect(warn).toHaveBeenCalledWith(
        { userId: 'user-1', failure, error: 'It failed' },
        'A meal could not be estimated',
      );
    },
  );

  it('streams unavailable when the estimate throws', async () => {
    const response = await route(async () => {
      throw new Error('The database went away');
    }).handle(post());

    expect(await answerOf(response)).toEqual({ error: 'unavailable' });
  });

  it('keeps the answer alive with blank lines while the estimator works', async () => {
    vi.useFakeTimers();
    try {
      let finish = (_: MealEstimateResult) => {};
      const response = await route(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      ).handle(post());
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();

      expect(decoder.decode((await reader.read()).value)).toBe(
        '{"run":"run-1"}\n',
      );
      await vi.advanceTimersByTimeAsync(keepAliveMs * 2);
      expect(decoder.decode((await reader.read()).value)).toBe('\n');
      expect(decoder.decode((await reader.read()).value)).toBe('\n');

      finish({ estimated: false, failure: 'unreadable', message: 'No' });
      expect(decoder.decode((await reader.read()).value)).toBe(
        '{"error":"unreadable"}\n',
      );
      expect((await reader.read()).done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps estimating when the browser goes away, for it to follow the run again', async () => {
    let finish = (_: MealEstimateResult) => {};
    const { handle, follow } = route(
      ({ onProgress }) =>
        new Promise((resolve) => {
          onProgress?.({ kind: 'thinking', text: 'Porridge.' });
          onProgress?.({ kind: 'searching', query: 'oats' });
          finish = resolve;
        }),
    );
    const response = await handle(post());
    await response.body?.cancel();

    const followed = await follow('run-1', 1);
    finish({ estimated: true, estimate });

    expect(followed.status).toBe(200);
    expect(await linesOf(followed)).toMatchObject([
      { progress: { kind: 'searching', query: 'oats' } },
      { draft: { items: [{ name: 'Rolled oats' }] } },
    ]);
  });
});

describe('following a meal estimate run', () => {
  it('answers what is left of a finished run and ends', async () => {
    const { handle, follow } = route(async ({ onProgress }) => {
      onProgress?.({ kind: 'searching', query: 'oats' });
      return { estimated: false, failure: 'unreadable', message: 'No' };
    });
    await (await handle(post())).text();

    expect(await linesOf(await follow('run-1'))).toEqual([
      { progress: { kind: 'searching', query: 'oats' } },
      { error: 'unreadable' },
    ]);
    expect(await linesOf(await follow('run-1', 2))).toEqual([]);
  });

  it("answers 404 for another user's run and one it does not know", async () => {
    const { handle, follow } = route();
    await (await handle(post())).text();

    expect((await follow('run-1', 0, 'user-2')).status).toBe(404);
    const unknown = await follow('run-2');
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'RUN_NOT_FOUND' });
  });

  it('answers 401 without a session', async () => {
    const { handle, follow } = route();
    await (await handle(post())).text();

    expect((await follow('run-1', 0, null)).status).toBe(401);
  });

  it.each(['-1', '1.5', 'two'])(
    'answers 400 for lines after %s',
    async (after) => {
      const { handle, runs } = route();
      await (await handle(post())).text();

      const response = await mealEstimateRunRoute({ resolveCaller, runs })(
        new Request(`http://localhost/api/meal-estimate/run-1?after=${after}`, {
          headers: { [signedInHeader]: 'user-1' },
        }),
        'run-1',
      );

      expect(response.status).toBe(400);
    },
  );

  it('forgets a finished run after a while', async () => {
    vi.useFakeTimers();
    try {
      const { handle, follow } = route(
        undefined,
        mealEstimateRuns({ newId: () => 'run-1', keptMs: 1000 }),
      );
      await (await handle(post())).text();

      expect((await follow('run-1', 2)).status).toBe(200);
      await vi.advanceTimersByTimeAsync(1000);
      expect((await follow('run-1', 2)).status).toBe(404);
    } finally {
      vi.useRealTimers();
    }
  });
});
