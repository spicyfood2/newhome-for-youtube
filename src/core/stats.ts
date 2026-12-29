import { toLocalDateKey } from './clock';
import {
  createEmptyDayStats,
  type DayStats,
  type StatsDays,
  type StatsLastLoad,
  type VideoRecord,
} from './model';
import { PUSHY_CHANNEL_LIMIT, STATS_WINDOW_DAYS } from './settings';

export interface FeedStats {
  hidden7d: number;
  pushy: { key: string; name: string; impressions: number }[];
  freshLatest: number | null;
  fresh7d: number | null;
}

function fraction(fresh: number, served: number) {
  return served === 0 ? null : fresh / served;
}

export function canonicalChannel(key: string | null): key is string {
  return key !== null && /^(@[\p{L}\p{M}\p{N}._·-]+|UC[A-Za-z0-9_-]{22})$/u.test(key);
}

// Use attribution on this impression, never cached metadata from a previous load.
export function addImpressions(
  day: DayStats = createEmptyDayStats(),
  items: readonly (Pick<VideoRecord, 'ch' | 'chn'> & { videoId: string })[],
  accepted: readonly string[],
  now: number,
): DayStats {
  const ch = { ...day.ch };
  const pending = new Set(accepted);
  for (const item of items) {
    if (!pending.delete(item.videoId) || !canonicalChannel(item.ch)) continue;
    const prev = ch[item.ch];
    ch[item.ch] = {
      n: item.chn ?? prev?.n ?? item.ch,
      imp: (prev?.imp ?? 0) + 1,
      clk: prev?.clk ?? 0,
      lastImp: now,
    };
  }
  return { ...day, imp: day.imp + accepted.length, ch };
}

export function projectStats(
  days: Readonly<StatsDays>,
  latest: Readonly<StatsLastLoad>,
  now: number,
): FeedStats {
  let hidden7d = 0;
  let fresh = 0;
  let served = 0;
  const channels = new Map<
    string,
    { name: string; impressions: number; clicks: number; lastImp: number }
  >();
  const date = new Date(now);
  // Local noon and calendar subtraction keep each date distinct across DST changes.
  date.setHours(12, 0, 0, 0);
  for (let i = 0; i < STATS_WINDOW_DAYS; i++) {
    const day = days[toLocalDateKey(date.getTime())];
    date.setDate(date.getDate() - 1);
    if (!day) continue;
    hidden7d += day.hides;
    fresh += day.fresh;
    served += day.served;
    for (const [key, row] of Object.entries(day.ch)) {
      if (!canonicalChannel(key)) continue;
      const total = channels.get(key) ?? {
        name: row.n || key,
        impressions: 0,
        clicks: 0,
        lastImp: 0,
      };
      total.impressions += row.imp;
      total.clicks += row.clk;
      if (row.lastImp > total.lastImp) {
        total.name = row.n || key;
        total.lastImp = row.lastImp;
      }
      channels.set(key, total);
    }
  }
  const pushy = [...channels]
    .filter(([, c]) => c.impressions > 0 && c.clicks === 0)
    .sort(
      ([aKey, a], [bKey, b]) =>
        b.impressions - a.impressions ||
        b.lastImp - a.lastImp ||
        (aKey < bKey ? -1 : aKey > bKey ? 1 : 0),
    )
    .slice(0, PUSHY_CHANNEL_LIMIT)
    .map(([key, { name, impressions }]) => ({ key, name, impressions }));
  return {
    hidden7d,
    pushy,
    freshLatest: fraction(latest.fresh, latest.served),
    fresh7d: fraction(fresh, served),
  };
}
