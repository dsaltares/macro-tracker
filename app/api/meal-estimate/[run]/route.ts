import { resolveCaller } from '@/lib/auth/caller';
import { mealEstimateRunRoute } from '@/lib/meal-estimate/route';
import { getMealEstimateRuns } from '@/lib/meal-estimate/runs';

export const GET = async (
  request: Request,
  { params }: { params: Promise<{ run: string }> },
) =>
  mealEstimateRunRoute({ resolveCaller, runs: getMealEstimateRuns() })(
    request,
    (await params).run,
  );
