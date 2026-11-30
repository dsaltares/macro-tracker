'use client';

import { IconChevronRight } from '@tabler/icons-react';
import { keepPreviousData, skipToken, useQuery } from '@tanstack/react-query';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { type ReactNode, useId, useMemo, useState } from 'react';
import { FormError } from '@/components/auth/fields';
import { WeightTrendFigure } from '@/components/body/weight-chart';
import { ChartSkeleton } from '@/components/chart-skeleton';
import { nutrientNames } from '@/components/nutrients/nutrient-names';
import { formatShare } from '@/components/nutrients/progress';
import { LlmUsageSection } from '@/components/trends/llm-usage-section';
import { macros } from '@/components/trends/macros';
import { useTrendEnd } from '@/components/trends/use-trend-end';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { useToday } from '@/components/use-today';
import {
  formatWeeklyRate,
  pointsInRange,
  weeklyRate,
  weightTrend,
} from '@/lib/domain/body/trend';
import { addDays, formatDay } from '@/lib/domain/dates';
import { formatAmount, roundAmount } from '@/lib/domain/nutrition/format';
import type { NutrientVector } from '@/lib/domain/nutrition/vector';
import {
  averageOf,
  completeAverage,
  rollingAverageDays,
} from '@/lib/domain/trends/aggregations';
import { routes } from '@/lib/routes';
import { useTRPC } from '@/lib/trpc/client';

export const loadFailed = 'Your trends could not be loaded.';

export const trendRangeOptions = [
  { id: '7d', label: '7 days', days: 7 },
  { id: '30d', label: '30 days', days: 30 },
  { id: '90d', label: '90 days', days: 90 },
] as const;

type TrendRangeOption = (typeof trendRangeOptions)[number];

const defaultRange = trendRangeOptions[1];

const EnergyChartPlot = dynamic(
  () =>
    import('@/components/trends/trend-charts').then(
      ({ EnergyChartPlot }) => EnergyChartPlot,
    ),
  { ssr: false, loading: ChartSkeleton },
);

const MacroChartPlot = dynamic(
  () =>
    import('@/components/trends/trend-charts').then(
      ({ MacroChartPlot }) => MacroChartPlot,
    ),
  { ssr: false, loading: ChartSkeleton },
);

type Day = {
  date: string;
  complete: boolean;
  totals: NutrientVector;
  rollingAverage: NutrientVector | null;
  goal: NutrientVector | null;
};

const kcal = (vector: NutrientVector | null | undefined) =>
  vector?.energy_kcal === undefined
    ? null
    : roundAmount(vector.energy_kcal, 'kcal');

const grams = (amount: number | undefined) => roundAmount(amount ?? 0, 'g');

const daysComplete = (complete: number, days: number) =>
  `${complete} of ${days} days fully logged`;

type TrendData = { from: string; to: string; days: readonly Day[] };

const energySummary = (
  { from, to, days }: TrendData,
  average: NutrientVector,
) => {
  const last = days.at(-1);
  const completeCount = days.filter(({ complete }) => complete).length;
  const goal = averageOf(
    days.flatMap(({ complete, goal }) => (complete && goal ? [goal] : [])),
  );
  const against =
    goal?.energy_kcal === undefined
      ? ''
      : ` against a goal of ${formatAmount(goal.energy_kcal, 'kcal')}`;
  const rolling = last?.rollingAverage?.energy_kcal;
  const lately =
    rolling === undefined
      ? ''
      : ` The ${rollingAverageDays}-day average ends at ${formatAmount(rolling, 'kcal')}.`;
  return (
    `From ${formatDay(from)} to ${formatDay(to)}: ` +
    `${daysComplete(completeCount, days.length)}, ` +
    `averaging ${formatAmount(average.energy_kcal ?? 0, 'kcal')} a day${against}.${lately}`
  );
};

const macroSummary = (average: NutrientVector) =>
  `On an average fully logged day: ${macros
    .map(
      (key) =>
        `${nutrientNames[key].toLowerCase()} ${formatAmount(average[key] ?? 0, 'g')}`,
    )
    .join(', ')}.`;

export function TrendsOverview() {
  const trpc = useTRPC();
  const today = useToday();
  const end = useTrendEnd();
  const [range, setRange] = useState<TrendRangeOption>(defaultRange);
  const trend = useQuery({
    ...trpc.trends.range.queryOptions(
      end === null
        ? skipToken
        : { from: addDays(end, 1 - range.days), to: end },
    ),
    placeholderData: keepPreviousData,
  });
  const weights = useQuery(
    trpc.body.list.queryOptions({ metric: 'weight_kg' }),
  );

  const content = () => {
    if (trend.isError) {
      return <FormError>{loadFailed}</FormError>;
    }
    if (today === null || end === null || trend.isPending) {
      return <p className="text-muted-foreground text-sm">Loading…</p>;
    }
    const days = trend.data.days;
    const average = completeAverage(days);
    const weightPoints = weights.isSuccess
      ? pointsInRange(weightTrend(weights.data), range, today)
      : [];
    return (
      <>
        <Summary
          days={days}
          average={average}
          adherence={trend.data.adherence}
          rate={weeklyRate(weightPoints)}
        />
        {average === null ? (
          <p className="text-muted-foreground text-sm">
            No fully logged days in the last {range.label}.
          </p>
        ) : (
          <>
            <EnergyChart trend={trend.data} average={average} />
            <MacroChart days={days} average={average} />
          </>
        )}
        <WeightSection
          points={weightPoints}
          rangeLabel={range.label}
          loading={weights.isPending}
        />
        <LlmUsageSection
          from={trend.data.from}
          to={trend.data.to}
          rangeLabel={range.label}
        />
      </>
    );
  };

  return (
    <div className="flex flex-col gap-6">
      <ToggleGroup
        aria-label="Range"
        variant="outline"
        size="sm"
        spacing={0}
        value={[range.id]}
        onValueChange={([id]) => {
          const chosen = trendRangeOptions.find(
            (candidate) => candidate.id === id,
          );
          if (chosen !== undefined) {
            setRange(chosen);
          }
        }}
      >
        {trendRangeOptions.map(({ id, label }) => (
          <ToggleGroupItem key={id} value={id}>
            {label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      {content()}
    </div>
  );
}

function SummaryItem({ term, children }: { term: string; children: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-muted-foreground text-sm">{term}</dt>
      <dd className="font-semibold text-lg tabular-nums">{children}</dd>
    </div>
  );
}

function Summary({
  days,
  average,
  adherence,
  rate,
}: {
  days: readonly Day[];
  average: NutrientVector | null;
  adherence: number | null;
  rate: number | null;
}) {
  const headingId = useId();
  const completeCount = days.filter(({ complete }) => complete).length;
  const none = '–';

  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-4 rounded-lg border p-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id={headingId} className="font-semibold">
          Summary
        </h2>
        <p className="text-muted-foreground text-sm">
          {daysComplete(completeCount, days.length)}
        </p>
      </div>
      <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
        <SummaryItem term="Average energy">
          {average === null
            ? none
            : formatAmount(average.energy_kcal ?? 0, 'kcal')}
        </SummaryItem>
        {macros.map((key) => (
          <SummaryItem
            key={key}
            term={`Average ${nutrientNames[key].toLowerCase()}`}
          >
            {average === null ? none : formatAmount(average[key] ?? 0, 'g')}
          </SummaryItem>
        ))}
        <SummaryItem term="Adherence">
          {adherence === null ? none : formatShare(adherence)}
        </SummaryItem>
        <SummaryItem term="Weekly weight rate">
          {rate === null ? none : formatWeeklyRate(rate)}
        </SummaryItem>
      </dl>
      <Link
        href={routes.nutrientReport}
        className="flex min-h-11 items-center gap-1 self-end text-muted-foreground text-sm hover:text-foreground"
      >
        Nutrient report
        <IconChevronRight className="size-4" />
      </Link>
    </section>
  );
}

function ChartSection({
  title,
  summary,
  children,
}: {
  title: string;
  summary: string;
  children: ReactNode;
}) {
  const headingId = useId();
  const summaryId = useId();

  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-4 rounded-lg border p-4"
    >
      <h2 id={headingId} className="font-semibold">
        {title}
      </h2>
      <figure className="m-0" aria-labelledby={summaryId}>
        <figcaption id={summaryId} className="sr-only">
          {summary}
        </figcaption>
        {children}
      </figure>
    </section>
  );
}

function EnergyChart({
  trend,
  average,
}: {
  trend: TrendData;
  average: NutrientVector;
}) {
  const { days } = trend;
  const rows = useMemo(
    () =>
      days.map(({ date, complete, totals, rollingAverage, goal }) => ({
        date,
        kcal: complete ? kcal(totals) : null,
        average: kcal(rollingAverage),
        goal: kcal(goal),
      })),
    [days],
  );

  return (
    <ChartSection title="Energy" summary={energySummary(trend, average)}>
      <EnergyChartPlot rows={rows} />
    </ChartSection>
  );
}

function MacroChart({
  days,
  average,
}: {
  days: readonly Day[];
  average: NutrientVector;
}) {
  const rows = useMemo(
    () =>
      days.map(({ date, complete, totals }) => ({
        date,
        ...Object.fromEntries(
          macros.map((key) => [key, complete ? grams(totals[key]) : null]),
        ),
      })),
    [days],
  );

  return (
    <ChartSection title="Macros" summary={macroSummary(average)}>
      <MacroChartPlot rows={rows} />
    </ChartSection>
  );
}

function WeightSection({
  points,
  rangeLabel,
  loading,
}: {
  points: ReturnType<typeof pointsInRange>;
  rangeLabel: string;
  loading: boolean;
}) {
  const headingId = useId();
  const first = points.at(0);
  const last = points.at(-1);

  const chart = () => {
    if (loading) {
      return <p className="text-muted-foreground text-sm">Loading…</p>;
    }
    if (first === undefined || last === undefined) {
      return (
        <p className="text-muted-foreground text-sm">
          No weights in the last {rangeLabel}.
        </p>
      );
    }
    return <WeightTrendFigure points={points} first={first} last={last} />;
  };

  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-4 rounded-lg border p-4"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 id={headingId} className="font-semibold">
          Weight
        </h2>
        <Link
          href={routes.body}
          className="flex min-h-11 items-center gap-1 text-muted-foreground text-sm hover:text-foreground"
        >
          Weight log
          <IconChevronRight className="size-4" />
        </Link>
      </div>
      {chart()}
    </section>
  );
}
