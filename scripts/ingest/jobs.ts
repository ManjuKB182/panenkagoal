import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { COMPETITIONS, type Competition, type Fallback } from '../../src/config/competitions';
import { SITE } from '../../src/config/site';
import type { LeagueSnapshot, Match, NewsItem, Video } from '../../src/lib/types';
import { get, getJson, postForm, postJson } from './http';
import {
  isIslHighlight, matchHighlights, parseNewsSitemap, parseRss, toNewsItems, parseAiffArticles, parseAiffFixtures, parseAiffPointsTable, parseAiffScorers, parseIflFixtures, parseIflScorers,
  parseAiffMatchDetail, parseAiffTournamentSchedule, parseAiffTournamentStages, sumScorers, teamNamesFromTable,
  parseIslFixtures, parseIslScorers, parseIslStandings, parseKhelNowFeed, parseYouTubeFeed, seasonFromLabel, currentSeason, zeroStages, parseTransfermarktTable, latestSeasonMatches,
} from './parsers';
import { FEED as FEED_URL } from '../../src/lib/live';
import { readDataset, writeDataset } from './store';

const now = () => new Date().toISOString();

/** Merge by id; newer fetch wins. Keeps items older fetches saw but the source no longer returns. */
function mergeById<T extends { id: string }>(previous: T[] = [], fresh: T[]): T[] {
  const map = new Map(previous.map((x) => [x.id, x]));
  for (const x of fresh) map.set(x.id, { ...map.get(x.id), ...x });
  return [...map.values()];
}

const newestFirst = <T extends { publishedAt: string }>(xs: T[]) => xs.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));

// ---------- videos ----------

interface Show { slug: string; name: string; nameKn?: string; playlistId: string; titleMatch?: string }

/** youtube.com/shorts/<id> answers 200 for a Short and redirects (303) for a normal video. */
async function checkShort(id: string): Promise<boolean | undefined> {
  try {
    const res = await fetch(`https://www.youtube.com/shorts/${id}`, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    return res.status === 200 ? true : res.status >= 300 && res.status < 400 ? false : undefined;
  } catch {
    return undefined; // try again next run
  }
}

export async function videosJob(): Promise<boolean> {
  const { shows }: { shows: Show[] } = JSON.parse(await readFile(join(import.meta.dirname, '../../data/shows.json'), 'utf8'));
  const feed = (q: string) => get(`https://www.youtube.com/feeds/videos.xml?${q}`);

  const latest = parseYouTubeFeed(await feed(`channel_id=${SITE.youtubeChannelId}`), 'panenka');
  const showOf = new Map<string, string>();
  const fromPlaylists: Video[] = [];
  for (const show of shows) {
    for (const v of parseYouTubeFeed(await feed(`playlist_id=${show.playlistId}`), 'panenka')) {
      showOf.set(v.id, show.slug);
      fromPlaylists.push(v);
    }
  }
  const prev = await readDataset<{ panenka: Video[]; isl: Video[] }>('videos');
  // Playlist feeds only return 15 entries, so newer episodes are matched to a show by title too.
  const byTitle = (title: string) => shows.find((s) => s.titleMatch && new RegExp(s.titleMatch, 'i').test(title))?.slug;
  const panenka = newestFirst(
    mergeById(prev?.panenka, [...fromPlaylists, ...latest]).map((v) => ({ ...v, show: showOf.get(v.id) ?? v.show ?? byTitle(v.title) })),
  ).slice(0, 400);
  for (const v of panenka) if (v.short === undefined) v.short = await checkShort(v.id);

  const islAll = parseYouTubeFeed(await feed(`channel_id=${SITE.islChannelId}`), 'isl');
  const isl = newestFirst(mergeById(prev?.isl, islAll.filter((v) => isIslHighlight(v.title)))).slice(0, 60);

  return writeDataset('videos', { updatedAt: now(), panenka, isl });
}

/** Pair finished ISL fixtures with the channel's highlight videos. RSS covers new uploads; YT_API_KEY (optional) backfills older ones. */
export async function highlightsJob(): Promise<boolean> {
  const fixtures = (await readDataset<{ fixtures: any[] }>('leagues/isl'))?.fixtures ?? [];
  const videos: { id: string; title: string; publishedAt: string }[] = [];
  const rss = parseYouTubeFeed(await get(`https://www.youtube.com/feeds/videos.xml?channel_id=${SITE.islChannelId}`), 'isl');
  videos.push(...rss);
  videos.push(...((await readDataset<{ isl: Video[] }>('videos'))?.isl ?? []));
  const key = process.env.YT_API_KEY;
  if (key) {
    const uploads = 'UU' + SITE.islChannelId.slice(2);
    let page = '';
    for (let i = 0; i < 12; i++) {
      const r: any = await getJson(`https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&maxResults=50&playlistId=${uploads}&key=${key}${page ? `&pageToken=${page}` : ''}`);
      for (const it of r.items ?? []) videos.push({ id: it.snippet.resourceId.videoId, title: it.snippet.title, publishedAt: it.snippet.publishedAt });
      page = r.nextPageToken;
      if (!page) break;
    }
  }
  const prev = (await readDataset<{ matches: Record<string, { id: string; title: string }[]> }>('highlights'))?.matches ?? {};
  const matches = { ...prev, ...matchHighlights(fixtures, videos) };
  return writeDataset('highlights', { updatedAt: now(), matches });
}

// ---------- ISL player dates of birth ----------

const ISL_GAME_URL = (id: string) => `https://www.indiansuperleague.com/football/live/india_sl/json/${id}.json`;
const ISL_PLAYER_URL = (id: string) => `https://www.indiansuperleague.com/football/static/india_sl/json/${id}_player.json`;

/**
 * Date of birth for every player in an ISL match, so the match page can show ages without calling the league
 * site once per player at request time (that fan-out blew the Worker's subrequest limit and dropped ages).
 * A finished match is recorded in `done` once all its players were looked up, so it is never fetched again.
 * Players without a published profile are remembered in `missing` and retried a few times at most.
 */
export async function islDobsJob(): Promise<boolean> {
  type Dobs = { dobs: Record<string, string>; missing: Record<string, number>; done: string[] };
  const prev = (await readDataset<Dobs & { updatedAt: string }>('isl-dobs')) ?? { dobs: {}, missing: {}, done: [] };
  const dobs = { ...prev.dobs };
  const missing = { ...prev.missing };
  const done = new Set(prev.done);
  const feed: any = await getJson(FEED_URL);
  const horizon = Date.now() + 36 * 3600_000;
  const matches = (feed?.matches ?? []).filter((m: any) => !done.has(String(m.game_id)) && Date.parse(String(m.start_date)) <= horizon);
  for (const m of matches) {
    const gameId = String(m.game_id);
    let game: any;
    try { game = await getJson(ISL_GAME_URL(gameId)); } catch { continue; } // not published yet
    const ids = new Set<string>();
    for (const t of game?.teams ?? []) for (const p of t.players ?? []) ids.add(String(p.id));
    let complete = ids.size > 0;
    for (const id of ids) {
      if (dobs[id] || (missing[id] ?? 0) >= 3) continue;
      try {
        const dob = String((await getJson(ISL_PLAYER_URL(id)))?.bio?.date_of_birth ?? '');
        if (dob) { dobs[id] = dob; delete missing[id]; continue; }
      } catch { /* fall through: count it as missing */ }
      missing[id] = (missing[id] ?? 0) + 1;
      complete = false;
    }
    if (complete && m.event_state === 'R') done.add(gameId);
  }
  return writeDataset('isl-dobs', { updatedAt: now(), dobs, missing, done: [...done].sort() });
}

// ---------- news ----------

const FOOTBALL_URL = (r: { url: string }) => /\/(sports?\/)?football\//.test(r.url);

// Every outlet goes through the same Indian-football filter (parsers.classifyNews).
const NEWS_SOURCES: Array<{ source: NewsItem['source']; fetch: () => Promise<NewsItem[]> }> = [
  { source: 'AIFF', fetch: async () => parseAiffArticles(await get('https://www.the-aiff.com/articles')) },
  { source: 'KhelNow', fetch: async () => parseKhelNowFeed(await get('https://khelnow.com/feed')) },
  {
    source: 'The Hindu',
    fetch: async () => toNewsItems(parseRss(await get('https://www.thehindu.com/sport/football/feeder/default.rss')), 'The Hindu', () => true),
  },
  {
    // TOI has no football-only feed: take the sports feed and keep /sports/football/ links.
    source: 'Times of India',
    fetch: async () =>
      toNewsItems(parseRss(await get('https://timesofindia.indiatimes.com/rssfeeds/4719148.cms')).filter(FOOTBALL_URL), 'Times of India', () => true),
  },
  {
    // Deccan Herald has no section RSS; its Google News sitemap lists the last 48 hours.
    source: 'Deccan Herald',
    fetch: async () =>
      toNewsItems(parseNewsSitemap(await get('https://www.deccanherald.com/news_sitemap.xml')).filter(FOOTBALL_URL), 'Deccan Herald', () => true),
  },
];

export async function newsJob(): Promise<boolean> {
  const results = await Promise.allSettled(NEWS_SOURCES.map((s) => s.fetch()));
  const fresh = results.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  const failed = results.flatMap((r, i) => (r.status === 'rejected' ? [`${NEWS_SOURCES[i].source}: ${(r.reason as Error).message}`] : []));
  const prev = await readDataset<{ items: NewsItem[] }>('news');
  // Keep 30 days of headlines, newest first.
  const cutoff = new Date(Date.now() - 30 * 864e5).toISOString();
  const items = newestFirst(mergeById(prev?.items, fresh)).filter((n) => n.publishedAt >= cutoff).slice(0, 300);
  const changed = await writeDataset('news', { updatedAt: now(), items });
  if (failed.length) throw Object.assign(new Error(failed.join('; ')), { changed });
  return changed;
}

// ---------- leagues ----------

function seasonFromMatches(matches: Match[]): string {
  const first = matches.map((m) => m.kickoff).sort()[0];
  if (!first) return '';
  const d = new Date(first);
  const start = d.getUTCMonth() >= 6 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

// indianfootballleague.in serves the same JSON shape as AIFF. Its season is read from the newest fixtures; with no fixtures
// the season is unknown, and an unknown season is never accepted as current.
async function fetchIflSite(c: Competition, slug: string): Promise<Omit<LeagueSnapshot, 'updatedAt'>> {
  const url = 'https://indianfootballleague.in/wp-admin/admin-ajax.php';
  const [table, fixtures, stats] = await Promise.all([
    postForm(url, { action: 'points_table', league_slug: slug }),
    postForm(url, { action: 'fixtures', league_slug: slug }),
    postForm(url, { action: 'stats', league_slug: slug }),
  ]);
  const { season, matches } = latestSeasonMatches(parseIflFixtures(fixtures));
  return {
    slug: c.slug, seasonLabel: `${c.name} ${season}`, season,
    stages: parseAiffPointsTable(table), fixtures: matches, scorers: parseIflScorers(stats),
  };
}

async function fetchLeague(c: Competition, prev: LeagueSnapshot | null): Promise<Omit<LeagueSnapshot, 'updatedAt'> | null> {
  const s = c.source;
  if (s.kind === 'isl') {
    const base = 'https://www.indiansuperleague.com/football';
    const [table, fixtures, scorers] = await Promise.all([
      getJson(`${base}/live/india_sl/json/${s.seriesId}_standings.json`),
      getJson(`https://www.indiansuperleague.com/default.aspx?methodtype=3&client=8&sport=2&league=0&timezone=0530&language=en&tournament=${s.tournament}`),
      getJson(`${base}/static/india_sl/json/15_${s.seriesId}_138_stats.json`),
    ]);
    const label = fixtures?.matches?.[0]?.series_name ?? 'Indian Super League';
    return {
      slug: c.slug, seasonLabel: label, season: seasonFromLabel(label),
      stages: parseIslStandings(table), fixtures: parseIslFixtures(fixtures), scorers: parseIslScorers(scorers),
    };
  }
  if (s.kind === 'aiff') {
    const api = 'https://www.the-aiff.com/api/competition';
    const [table, fixtures, stats] = await Promise.all([
      getJson(`${api}/points-table/${s.type}`),
      getJson(`${api}/fixtures/${s.type}`),
      getJson(`${api}/stats/${s.type}`),
    ]);
    const { seasonLabel, matches } = parseAiffFixtures(fixtures);
    const season = seasonFromLabel(seasonLabel);
    // AIFF returns only the latest 10 fixtures, so accumulate across runs within the same season.
    const keep = prev && prev.season === season ? prev.fixtures : [];
    return {
      slug: c.slug, seasonLabel, season,
      stages: parseAiffPointsTable(table), fixtures: mergeById(keep, matches), scorers: parseAiffScorers(stats),
    };
  }
  if (s.kind === 'aiff-tournament') {
    const api = 'https://www.the-aiff.com/api';
    const [table, cal] = await Promise.all([
      getJson(`${api}/stats/points-table/${s.id}`),
      postJson(`${api}/calendar/event/${s.id}`, { month: 0, season_id: 0, event_type: 0, public: 1, year: new Date().getUTCFullYear(), competition_id: s.id, view_all: 1 }),
    ]);
    const names = teamNamesFromTable(table);
    const seasonLabel = String(cal?.tournament?.name ?? c.name).replace(/\s+/g, ' ').trim();
    const season = seasonFromLabel(seasonLabel);
    const before = prev && prev.season === season ? new Map(prev.fixtures.map((m) => [m.id, m])) : new Map<string, Match>();
    const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    const fixtures: Match[] = [];
    let throttled = false;
    for (const m of parseAiffTournamentSchedule(cal, names)) {
      const old = before.get(m.id);
      // Finished matches on earlier days are kept as stored; today's and unseen past matches are fetched for score and scorers.
      // A stored 0-0 with no goals may be the old blank-score bug, so it is fetched again rather than trusted.
      const suspect0 = old?.homeScore === 0 && old?.awayScore === 0 && !old?.goals?.length;
      if (old?.status === 'ft' && old.goals && !suspect0 && old.kickoff.slice(0, 10) < today) { fixtures.push(old); continue; }
      if (m.kickoff.slice(0, 10) > today) { fixtures.push(m); continue; }
      // Be gentle: one request at a time, and stop for this run if AIFF pushes back. The next run picks up where this one stopped.
      let detail: ReturnType<typeof parseAiffMatchDetail> | undefined;
      if (!throttled) {
        try {
          await new Promise((r) => setTimeout(r, 600));
          detail = parseAiffMatchDetail(await getJson(`${api}/fixtures/cms/${m.id.slice(5)}`), names);
        } catch (e) {
          throttled = /429|5\d\d/.test((e as Error).message);
          console.warn(`::warning::KSFA SD match ${m.id}: ${(e as Error).message}`);
        }
      }
      if (!detail) { fixtures.push(old ?? m); continue; }
      fixtures.push(detail.finished ? { ...m, status: 'ft', homeScore: detail.homeScore, awayScore: detail.awayScore, goals: detail.goals } : m);
    }
    return {
      slug: c.slug, seasonLabel, season,
      stages: parseAiffTournamentStages(table), fixtures, scorers: sumScorers(fixtures.flatMap((m) => m.goals ?? [])),
    };
  }
  if (s.kind === 'ifl') return fetchIflSite(c, s.slug);
  return null; // manual leagues are computed at build time from data/manual
}

// Transfermarkt rejects bot-style user agents (empty 202), so this one source is fetched with a browser one. Only runs at season start.
async function transfermarktStages(code: string, season: string) {
  try {
    const year = season.slice(0, 4);
    const html = await get(`https://www.transfermarkt.co.in/x/tabelle/wettbewerb/${code}?saison_id=${year}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36', 'Accept-Language': 'en' },
    });
    const t = parseTransfermarktTable(html);
    if (t.season !== season || !t.stages.length) { console.warn(`::notice::Transfermarkt ${code}: no ${season} table yet (page says ${t.season || 'unknown'})`); return null; }
    return t.stages;
  } catch (e) {
    console.warn(`::warning::Transfermarkt ${code}: ${(e as Error).message}`);
    return null;
  }
}

async function fromFallback(c: Competition, fb: Fallback, season: string): Promise<Omit<LeagueSnapshot, 'updatedAt'> | null> {
  try {
    if (fb.kind === 'ifl') {
      const r = await fetchIflSite(c, fb.slug);
      if (r.season === season && r.stages.length) return r;
      console.warn(`::notice::${c.short}: indianfootballleague.in has no ${season} data yet (${r.season || 'no fixtures'})`);
      return null;
    }
    const stages = await transfermarktStages(fb.code, season);
    return stages ? { slug: c.slug, seasonLabel: `${c.name} ${season}`, season, stages, fixtures: [], scorers: [] } : null;
  } catch (e) {
    console.warn(`::warning::${c.short} fallback ${fb.kind}: ${(e as Error).message}`);
    return null;
  }
}

export async function leaguesJob(only?: (c: Competition) => boolean): Promise<boolean> {
  let changed = false;
  const errors: string[] = [];
  for (const c of COMPETITIONS.filter(only ?? (() => true))) {
    try {
      const key = `leagues/${c.slug}`;
      const prev = await readDataset<LeagueSnapshot>(key);
      let snap = await fetchLeague(c, prev);
      const cur = currentSeason();
      const stale = (x: { season: string } | null) => !x || (/^\d{4}-\d{2}$/.test(x.season) && x.season < cur);
      // The main source still publishes last season (e.g. AIFF before a new season starts): try each fallback in order and take
      // the first one that is really on this season. Otherwise show this season's table with the same teams at zero and no
      // fixtures. Last season is archived, never shown.
      if (stale(snap)) {
        let found: Omit<LeagueSnapshot, 'updatedAt'> | null = null;
        for (const fb of c.fallbacks ?? []) {
          found = await fromFallback(c, fb, cur);
          if (found) break;
        }
        if (found) snap = found;
        // Nothing on this season yet: keep the table we already have for it (e.g. the Transfermarkt one), never relabel last season's teams.
        else if (prev && prev.season === cur) snap = prev;
        else if (snap) snap = { ...snap, season: cur, seasonLabel: `${c.name} ${cur}`, stages: zeroStages(snap.stages), fixtures: [], scorers: [] };
      }
      if (!snap) continue;
      if (prev && prev.season && snap.season && prev.season !== snap.season) {
        // New season detected: archive the old one before overwriting.
        await writeDataset(`leagues/archive/${c.slug}-${prev.season}`, prev);
        console.log(`::notice::${c.short}: new season ${snap.season} (archived ${prev.season})`);
      }
      changed = (await writeDataset(key, { ...snap, updatedAt: now() })) || changed;
    } catch (e) {
      // One broken source must not stop the others.
      errors.push(`${c.short}: ${(e as Error).message}`);
    }
  }
  if (errors.length) throw Object.assign(new Error(errors.join('; ')), { changed });
  return changed;
}

export const islJob = () => leaguesJob((c) => c.source.kind === 'isl');
export const aiffIflJob = () => leaguesJob((c) => c.source.kind === 'ifl' || (c.source.kind === 'aiff' && c.section !== 'youth'));
export const stateLeagueJob = () => leaguesJob((c) => c.source.kind === 'aiff-tournament' && c.section !== 'youth');
export const youthJob = () => leaguesJob((c) => (c.source.kind === 'aiff' || c.source.kind === 'aiff-tournament') && c.section === 'youth');
