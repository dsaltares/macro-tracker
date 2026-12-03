import type { Kysely } from 'kysely';
import type { Logger } from 'pino';
import type { EstimateMeal } from '../ai/meal-estimator.ts';
import type { AiFailure } from '../ai/structured-output.ts';
import { llmCallRecorder } from '../db/llm-calls.ts';
import {
  mealEstimatorFoods,
  resolveMealMatches,
} from '../db/meal-estimator-foods.ts';
import type { Database } from '../db/schema.ts';
import {
  maxMealDescriptionLength,
  maxMealPhotos,
  mealDraft,
  type PreviousEstimate,
  previousEstimateSchema,
} from '../domain/diary/meal-estimate.ts';
import {
  declaredLength,
  isJpegOrWebp,
  maxPhotoBytes,
  readUpTo,
} from '../photo-upload.ts';
import type { Caller } from '../trpc/context.ts';
import type { FollowRun, MealEstimateLine, MealEstimateRuns } from './runs.ts';

const maxFieldBytes = 256 * 1024;

// The browser shrinks each meal photo to a few hundred kilobytes, so the whole
// request is capped well under maxMealPhotos * maxPhotoBytes, which is held in memory.
const maxMealPhotosBytes = 32 * 1024 * 1024;

export const maxMealEstimateBytes = maxMealPhotosBytes + maxFieldBytes;

export type MealEstimateError =
  | 'UNAUTHORIZED'
  | 'MEAL_ESTIMATES_OFF'
  | 'PHOTO_TOO_LARGE'
  | 'UNSUPPORTED_PHOTO'
  | 'INVALID_REQUEST'
  | 'RUN_NOT_FOUND'
  | AiFailure;

const failed = (error: MealEstimateError, status: number) =>
  Response.json({ error }, { status });

const invalid = () => failed('INVALID_REQUEST', 400);

type MealEstimateForm = {
  photos: File[];
  description: string | null;
  previous: PreviousEstimate | undefined;
};

const formOf = async (
  contentType: string | null,
  body: Uint8Array<ArrayBuffer>,
): Promise<FormData | null> => {
  if (!contentType?.startsWith('multipart/form-data')) {
    return null;
  }
  try {
    return await new Response(body, {
      headers: { 'content-type': contentType },
    }).formData();
  } catch {
    return null;
  }
};

const optionalText = (form: FormData, name: string) => {
  const value = form.get(name);
  if (value === null) {
    return null;
  }
  return typeof value === 'string' ? value.trim() || null : undefined;
};

const previousOf = (text: string | null) => {
  if (text === null) {
    return { success: true, data: undefined } as const;
  }
  try {
    return previousEstimateSchema.safeParse(JSON.parse(text));
  } catch {
    return { success: false } as const;
  }
};

const photosOf = (form: FormData) => {
  const photos = form.getAll('photos');
  return photos.length > 0 &&
    photos.length <= maxMealPhotos &&
    photos.every((photo): photo is File => photo instanceof File)
    ? photos
    : null;
};

const fieldsOf = (form: FormData): MealEstimateForm | null => {
  const photos = photosOf(form);
  const description = optionalText(form, 'description');
  const previousText = optionalText(form, 'previous');
  if (
    photos === null ||
    description === undefined ||
    (description?.length ?? 0) > maxMealDescriptionLength ||
    previousText === undefined
  ) {
    return null;
  }
  const previous = previousOf(previousText);
  return previous.success
    ? { photos, description, previous: previous.data }
    : null;
};

// A proxy in front of the server, such as Cloudflare's, drops a request whose answer has not
// started within 100 seconds, and an estimate of many photos can take longer. So once the
// request is valid the answer starts at once, 200, as newline-delimited JSON: a line `{ run }`
// naming the run, a line `{ progress }` for each thing the estimator does
// (`MealEstimateProgress`), a blank line every few seconds while it is quiet, and a last line
// `{ draft }` or the estimator's failure as `{ error }`.
export const keepAliveMs = 10_000;

export type { MealEstimateLine } from './runs.ts';

export type MealEstimateStreamLine = MealEstimateLine | { run: string };

const encoder = new TextEncoder();

const keepAlive = encoder.encode('\n');

const lineOf = (line: MealEstimateStreamLine) =>
  encoder.encode(`${JSON.stringify(line)}\n`);

const isLast = (line: MealEstimateLine) => !('progress' in line);

const followed = (
  runs: MealEstimateRuns,
  userId: string,
  runId: string,
  after: number,
  onLine: FollowRun,
) =>
  runs.follow(userId, runId, after, onLine) ?? {
    finished: true,
    stop: () => {},
  };

const streamed = (
  first: MealEstimateStreamLine | null,
  follow: (onLine: FollowRun) => { finished: boolean; stop: () => void },
) => {
  let timer: ReturnType<typeof setInterval> | undefined;
  let stop = () => {};
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => {
      const close = () => {
        clearInterval(timer);
        stop();
        try {
          controller.close();
        } catch {
          // The browser went away and cancelled the stream.
        }
      };
      const send = (chunk: Uint8Array) => {
        try {
          controller.enqueue(chunk);
        } catch {
          // The browser went away and cancelled the stream.
        }
      };
      send(first === null ? keepAlive : lineOf(first));
      timer = setInterval(() => send(keepAlive), keepAliveMs);
      const following = follow((line) => {
        send(lineOf(line));
        if (isLast(line)) {
          close();
        }
      });
      stop = following.stop;
      if (following.finished) {
        close();
      }
    },
    cancel: () => {
      clearInterval(timer);
      stop();
    },
  });
  return new Response(body, {
    headers: {
      'content-type': 'application/x-ndjson',
      // no-transform keeps Next's compression and the proxy's from holding the lines back.
      'cache-control': 'no-store, no-transform',
      'x-accel-buffering': 'no',
    },
  });
};

export type MealEstimateRouteOptions = {
  estimateMeal: EstimateMeal | null;
  resolveCaller: (headers: Headers) => Promise<Caller | null>;
  db: Kysely<Database>;
  logger: Logger;
  runs: MealEstimateRuns;
};

export const mealEstimateRoute =
  ({
    estimateMeal,
    resolveCaller,
    db,
    logger,
    runs,
  }: MealEstimateRouteOptions) =>
  async (request: Request) => {
    const caller = await resolveCaller(request.headers);
    if (caller === null) {
      return failed('UNAUTHORIZED', 401);
    }
    if (estimateMeal === null) {
      return failed('MEAL_ESTIMATES_OFF', 503);
    }
    const length = declaredLength(request.headers);
    if (length !== null && length > maxMealEstimateBytes) {
      return failed('PHOTO_TOO_LARGE', 413);
    }
    const body = await readUpTo(request.body, maxMealEstimateBytes);
    if (body === null) {
      return failed('PHOTO_TOO_LARGE', 413);
    }
    const form = await formOf(request.headers.get('content-type'), body);
    const fields = form === null ? null : fieldsOf(form);
    if (fields === null) {
      return invalid();
    }
    if (fields.photos.some(({ size }) => size > maxPhotoBytes)) {
      return failed('PHOTO_TOO_LARGE', 413);
    }
    const photos = await Promise.all(
      fields.photos.map(
        async (photo) => new Uint8Array(await photo.arrayBuffer()),
      ),
    );
    if (!photos.every(isJpegOrWebp)) {
      return failed('UNSUPPORTED_PHOTO', 415);
    }
    const reader = { db, userId: caller.userId };
    const runId = runs.start(caller.userId, async (onProgress) => {
      try {
        const result = await estimateMeal({
          photos,
          description: fields.description,
          foods: mealEstimatorFoods(reader),
          onProgress,
          recordCall: llmCallRecorder({ ...reader, logger }),
          ...(fields.previous === undefined
            ? {}
            : { previous: fields.previous }),
        });
        if (!result.estimated) {
          logger.warn(
            {
              userId: caller.userId,
              failure: result.failure,
              error: result.message,
            },
            'A meal could not be estimated',
          );
          return { error: result.failure };
        }
        return {
          draft: mealDraft(
            result.estimate,
            await resolveMealMatches(reader, result.estimate),
          ),
        };
      } catch (error) {
        logger.error({ err: error }, 'A meal estimate failed');
        return { error: 'unavailable' };
      }
    });
    return streamed({ run: runId }, (onLine) =>
      followed(runs, caller.userId, runId, 0, onLine),
    );
  };

export type MealEstimateRunRouteOptions = {
  resolveCaller: (headers: Headers) => Promise<Caller | null>;
  runs: MealEstimateRuns;
};

const afterOf = (url: string) => {
  const after = Number(new URL(url).searchParams.get('after') ?? 0);
  return Number.isSafeInteger(after) && after >= 0 ? after : null;
};

export const mealEstimateRunRoute =
  ({ resolveCaller, runs }: MealEstimateRunRouteOptions) =>
  async (request: Request, runId: string) => {
    const caller = await resolveCaller(request.headers);
    if (caller === null) {
      return failed('UNAUTHORIZED', 401);
    }
    const after = afterOf(request.url);
    if (after === null) {
      return invalid();
    }
    if (!runs.owns(caller.userId, runId)) {
      return failed('RUN_NOT_FOUND', 404);
    }
    return streamed(null, (onLine) =>
      followed(runs, caller.userId, runId, after, onLine),
    );
  };
