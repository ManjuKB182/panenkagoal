// Finished matches from the AIFF leagues' season snapshots (data/snapshots/leagues), for the "league results" card on
// match pages that have no live league feed of their own. ISL is served from its live feed instead.
import ifl from '../../data/snapshots/leagues/ifl.json';
import iLeague2 from '../../data/snapshots/leagues/i-league-2.json';
import iLeague3 from '../../data/snapshots/leagues/i-league-3.json';
import iwl from '../../data/snapshots/leagues/iwl.json';
import iwl2 from '../../data/snapshots/leagues/iwl-2.json';
import bdfaSd from '../../data/snapshots/leagues/bdfa-sd.json';
import eliteU18 from '../../data/snapshots/leagues/elite-u18.json';
import juniorU15 from '../../data/snapshots/leagues/junior-u15.json';
import subJuniorU13 from '../../data/snapshots/leagues/sub-junior-u13.json';
import rfdlU21 from '../../data/snapshots/leagues/rfdl-u21.json';

interface Fixture { id: string; kickoff: string; home: string; away: string; status: string; homeScore?: number; awayScore?: number }
const LEAGUES = [ifl, iLeague2, iLeague3, iwl, iwl2, bdfaSd, eliteU18, juniorU15, subJuniorU13, rfdlU21] as unknown as { fixtures: Fixture[] }[];

/** The latest finished matches of the league that contains `id` (newest first, `id` itself left out). Empty when the match is in no snapshot. */
export function leagueResults(id: string, limit = 6) {
  const league = LEAGUES.find((l) => l.fixtures.some((f) => f.id === id));
  if (!league) return [];
  return league.fixtures
    .filter((f) => f.status === 'ft' && f.id !== id)
    .sort((a, b) => b.kickoff.localeCompare(a.kickoff))
    .slice(0, limit)
    .map((f) => ({ id: f.id, home: f.home, away: f.away, homeScore: f.homeScore, awayScore: f.awayScore, kickoff: f.kickoff }));
}
