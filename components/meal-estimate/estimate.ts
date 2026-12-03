import {
  errorOf,
  postWithProgress,
  type UploadProgress,
} from '@/components/label-scan/photo';
import type {
  MealDraft,
  MealEstimateProgress,
  PreviousEstimate,
} from '@/lib/domain/diary/meal-estimate';
import type { MealEstimateError } from '@/lib/meal-estimate/route';
import { routes } from '@/lib/routes';

export type EstimateError = MealEstimateError | 'offline';

export type EstimateResult =
  | { estimated: true; draft: MealDraft }
  | { estimated: false; error: EstimateError };

export type MealToEstimate = {
  photos: readonly Blob[];
  description: string;
  previous?: PreviousEstimate;
};

const extensions: Record<string, string> = {
  'image/webp': 'webp',
  'image/jpeg': 'jpg',
};

const formOf = ({ photos, description, previous }: MealToEstimate) => {
  const form = new FormData();
  for (const [index, photo] of photos.entries()) {
    form.append(
      'photos',
      photo,
      `photo-${index + 1}.${extensions[photo.type] ?? 'jpg'}`,
    );
  }
  if (description.trim() !== '') {
    form.append('description', description.trim());
  }
  if (previous !== undefined) {
    form.append('previous', JSON.stringify(previous));
  }
  return form;
};

const parsed = (line: string): unknown => {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
};

const isObject = (line: unknown): line is object =>
  typeof line === 'object' && line !== null;

const isProgress = (
  line: unknown,
): line is { progress: MealEstimateProgress } =>
  isObject(line) && 'progress' in line;

const isRun = (line: unknown): line is { run: string } =>
  isObject(line) && 'run' in line && typeof line.run === 'string';

type Answer = { draft?: MealDraft; error?: string };

// The route answers newline-delimited JSON: the run, progress lines, blank keep-alives, and a
// last line with the draft or the error. A refusal before the stream starts (401, 413…) is one
// JSON value. The run outlives the connection, so the reader is fed every connection to it in
// turn and counts the progress lines it has handed on, which a reconnection skips.
const lineReader = (onEstimating: (progress: MealEstimateProgress) => void) => {
  let pending = '';
  let runId: string | null = null;
  let seen = 0;
  let answer: Answer | undefined;
  const take = (line: string) => {
    if (line.trim() === '') {
      return;
    }
    const value = parsed(line);
    if (isRun(value)) {
      runId = value.run;
    } else if (isProgress(value)) {
      seen += 1;
      onEstimating(value.progress);
    } else if (isObject(value)) {
      answer = value;
    }
  };
  return {
    feed: (chunk: string) => {
      pending += chunk;
      const end = pending.lastIndexOf('\n') + 1;
      for (const line of pending.slice(0, end).split('\n')) {
        take(line);
      }
      pending = pending.slice(end);
    },
    end: () => {
      take(pending);
      pending = '';
    },
    runId: () => runId,
    seen: () => seen,
    answer: () => answer,
  };
};

type LineReader = ReturnType<typeof lineReader>;

// Twice the server's keep-alive with room to spare: a connection that has said nothing for this
// long is gone, as it is when Android froze the tab in the background.
export const stalledAfterMs = 25_000;

const watchStalls = () => {
  const stalled = new AbortController();
  let heardAt = Date.now();
  const check = () => {
    if (
      document.visibilityState === 'visible' &&
      Date.now() - heardAt > stalledAfterMs
    ) {
      stalled.abort();
    }
  };
  const timer = setInterval(check, stalledAfterMs / 5);
  document.addEventListener('visibilitychange', check);
  return {
    signal: stalled.signal,
    heard: () => {
      heardAt = Date.now();
    },
    stop: () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
    },
  };
};

const whenVisible = () =>
  new Promise<void>((resolve) => {
    const check = () => {
      if (document.visibilityState === 'visible') {
        document.removeEventListener('visibilitychange', check);
        resolve();
      }
    };
    document.addEventListener('visibilitychange', check);
    check();
  });

const post = async (
  meal: MealToEstimate,
  reader: LineReader,
  onProgress: UploadProgress,
) => {
  const stalls = watchStalls();
  let read = 0;
  const answer = await postWithProgress(
    routes.mealEstimate,
    formOf(meal),
    (sent) => {
      stalls.heard();
      onProgress(sent);
    },
    (text) => {
      stalls.heard();
      reader.feed(text.slice(read));
      read = text.length;
    },
    stalls.signal,
  );
  stalls.stop();
  return answer;
};

type Followed = { reached: true; ok: boolean } | { reached: false };

const follow = async (runId: string, reader: LineReader): Promise<Followed> => {
  const stalls = watchStalls();
  try {
    const response = await fetch(
      `${routes.mealEstimate}/${encodeURIComponent(runId)}?after=${reader.seen()}`,
      { cache: 'no-store', signal: stalls.signal },
    );
    stalls.heard();
    const decoder = new TextDecoder();
    for await (const chunk of response.body ?? []) {
      stalls.heard();
      reader.feed(decoder.decode(chunk, { stream: true }));
    }
    reader.feed(decoder.decode());
    return { reached: true, ok: response.ok };
  } catch {
    return { reached: false };
  } finally {
    stalls.stop();
    reader.end();
  }
};

export const maxFollowAttempts = 5;

const retryAfterMs = 2_000;

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const resultOf = (answer: Answer | undefined): EstimateResult =>
  answer?.draft !== undefined
    ? { estimated: true, draft: answer.draft }
    : { estimated: false, error: errorOf<EstimateError>(answer) };

export const requestMealEstimate = async (
  meal: MealToEstimate,
  onProgress: UploadProgress,
  onEstimating: (progress: MealEstimateProgress) => void = () => {},
): Promise<EstimateResult> => {
  const reader = lineReader(onEstimating);
  const posted = await post(meal, reader, onProgress);
  reader.end();
  // The route answers 200 as soon as the photos are valid and streams the estimate after, so a
  // failure of the estimator comes as `{ error }` with that 200.
  if (reader.answer() !== undefined || (posted.answered && !posted.ok)) {
    return resultOf(reader.answer());
  }
  const runId = reader.runId();
  if (runId === null) {
    return { estimated: false, error: 'offline' };
  }
  let failures = 0;
  while (failures < maxFollowAttempts) {
    await whenVisible();
    const seen = reader.seen();
    const followed = await follow(runId, reader);
    if (reader.answer() !== undefined || (followed.reached && !followed.ok)) {
      return resultOf(reader.answer());
    }
    failures = reader.seen() > seen ? 0 : failures + 1;
    await pause(retryAfterMs);
  }
  return { estimated: false, error: 'offline' };
};
