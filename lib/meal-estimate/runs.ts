import type { AiFailure } from '../ai/structured-output.ts';
import type {
  MealDraft,
  MealEstimateProgress,
} from '../domain/diary/meal-estimate.ts';

export type MealEstimateLine =
  | { progress: MealEstimateProgress }
  | { draft: MealDraft }
  | { error: AiFailure };

export type FollowRun = (line: MealEstimateLine) => void;

export type MealEstimateRuns = {
  start: (
    userId: string,
    work: (
      onProgress: (progress: MealEstimateProgress) => void,
    ) => Promise<MealEstimateLine>,
  ) => string;
  owns: (userId: string, runId: string) => boolean;
  follow: (
    userId: string,
    runId: string,
    after: number,
    onLine: FollowRun,
  ) => { finished: boolean; stop: () => void } | null;
};

export const keptRunMs = 15 * 60 * 1000;

type Run = {
  userId: string;
  lines: MealEstimateLine[];
  finished: boolean;
  followers: Set<FollowRun>;
};

export const mealEstimateRuns = ({
  keptMs = keptRunMs,
  newId = () => crypto.randomUUID(),
}: {
  keptMs?: number;
  newId?: () => string;
} = {}): MealEstimateRuns => {
  const runs = new Map<string, Run>();

  const push = (run: Run, line: MealEstimateLine) => {
    run.lines.push(line);
    for (const follower of run.followers) {
      follower(line);
    }
  };

  return {
    start: (userId, work) => {
      const runId = newId();
      const run: Run = {
        userId,
        lines: [],
        finished: false,
        followers: new Set(),
      };
      runs.set(runId, run);
      work((progress) => push(run, { progress }))
        .catch((): MealEstimateLine => ({ error: 'unavailable' }))
        .then((line) => {
          run.finished = true;
          push(run, line);
          run.followers.clear();
          setTimeout(() => runs.delete(runId), keptMs).unref?.();
        });
      return runId;
    },
    owns: (userId, runId) => runs.get(runId)?.userId === userId,
    follow: (userId, runId, after, onLine) => {
      const run = runs.get(runId);
      if (run === undefined || run.userId !== userId) {
        return null;
      }
      for (const line of run.lines.slice(after)) {
        onLine(line);
      }
      if (run.finished) {
        return { finished: true, stop: () => {} };
      }
      run.followers.add(onLine);
      return { finished: false, stop: () => run.followers.delete(onLine) };
    },
  };
};

// Each route handler is its own bundle, with its own copy of this module, so the POST that starts
// a run and the GET that follows it share the registry through the process instead.
const shared = globalThis as { mealEstimateRuns?: MealEstimateRuns };

export const getMealEstimateRuns = () => {
  shared.mealEstimateRuns ??= mealEstimateRuns();
  return shared.mealEstimateRuns;
};
