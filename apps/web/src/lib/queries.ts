// Reads for the lobby, the leaderboard and the profiles.
import type { Db } from "./db";
import type { StatFilter, StatRow } from "./stats";

/** A seat of a game as the lists show it: the name, and the player's number for the link to their profile (null for an AI). */
export interface SeatName {
  name: string;
  num: number | null;
}

/** The seats of a game, in order, with the numbers of the players. */
async function seatsOf(db: Db, gameId: string): Promise<SeatName[]> {
  return db.all<SeatName>(
    `SELECT p.name AS name, un.num AS num FROM game_players p LEFT JOIN user_nums un ON un.user_id = p.user_id
       WHERE p.game_id = ? ORDER BY p.seat`,
    gameId,
  );
}

export interface LobbyGame {
  id: string;
  /** the number of the game, in the address of its page (null for a game the Worker has not numbered yet: the long id then leads to the page) */
  num: number | null;
  rated: boolean;
  players: number;
  seats: SeatName[];
  clock: string;
  host: SeatName;
  /** the options that change how the game feels, for the badges on the lobby cards */
  promo: boolean;
  expansion: boolean;
  organizations: boolean;
  solo: boolean;
  /** "realtime" (minutes), "turnbased" (a day or more) or "none" (no clock), for the filter of the lobby */
  mode: "realtime" | "turnbased" | "none";
}

export interface PlayingGame {
  id: string;
  num: number | null;
  rated: boolean;
  players: number;
  seats: SeatName[];
  clock: string;
  started_at: number | null;
  actions: number;
  expansion: boolean;
  organizations: boolean;
  solo: boolean;
}

/** The games of the page of watching are the real ones: a sandbox game is practice and is not listed. */
const NOT_SANDBOX = `options_json NOT LIKE '%"sandbox":true%'`;

/** The games that are being played now, newest first, for the page where anybody can watch (`offset` and `limit` make the page). */
export async function playingGames(db: Db, limit = 100, offset = 0): Promise<PlayingGame[]> {
  const games = await db.all<{
    id: string;
    num: number | null;
    rated: number;
    options_json: string;
    clock_json: string;
    started_at: number | null;
    actions: number;
  }>(
    `SELECT g.id, gn.num, g.rated, g.options_json, g.clock_json, g.started_at, g.actions
       FROM games g LEFT JOIN game_nums gn ON gn.game_id = g.id WHERE g.status = 'playing' AND g.${NOT_SANDBOX}
      ORDER BY g.started_at DESC LIMIT ? OFFSET ?`,
    limit,
    offset,
  );
  const out: PlayingGame[] = [];
  for (const g of games) {
    const options = JSON.parse(g.options_json) as { players: number; expansion?: boolean; organizations?: boolean };
    const seats = await seatsOf(db, g.id);
    out.push({
      id: g.id,
      num: g.num,
      rated: g.rated === 1,
      players: options.players,
      seats,
      clock: describeClock(g.clock_json),
      started_at: g.started_at,
      actions: g.actions,
      expansion: options.expansion === true,
      organizations: options.organizations === true,
      solo: options.players === 1,
    });
  }
  return out;
}

export async function countPlayingGames(db: Db): Promise<number> {
  const row = (await db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM games WHERE status = 'playing' AND ${NOT_SANDBOX}`))[0];
  return row?.n ?? 0;
}

export interface EndedGame {
  id: string;
  num: number | null;
  rated: boolean;
  players: number;
  seats: { name: string; num: number | null; rank: number | null; score: number | null }[];
  /** completed, resigned, timeout or kicked */
  reason: string;
  /** the player who resigned or ran out of time */
  forfeit: string | null;
  ended_at: number | null;
  expansion: boolean;
  organizations: boolean;
  solo: boolean;
}

/** The games that are over (resigned and timed-out ones too), the latest first. */
export async function endedGames(db: Db, limit = 10, offset = 0): Promise<EndedGame[]> {
  const games = await db.all<{
    id: string;
    num: number | null;
    rated: number;
    options_json: string;
    reason: string | null;
    result_json: string | null;
    ended_at: number | null;
  }>(
    `SELECT g.id, gn.num, g.rated, g.options_json, g.reason, g.result_json, g.ended_at
       FROM games g LEFT JOIN game_nums gn ON gn.game_id = g.id WHERE g.status = 'finished' AND g.${NOT_SANDBOX}
      ORDER BY g.ended_at DESC LIMIT ? OFFSET ?`,
    limit,
    offset,
  );
  const out: EndedGame[] = [];
  for (const g of games) {
    const options = JSON.parse(g.options_json) as { players: number; expansion?: boolean; organizations?: boolean };
    const seats = await db.all<{ name: string; num: number | null; rank: number | null; score: number | null; seat: number }>(
      `SELECT p.name AS name, un.num AS num, p.rank AS rank, p.score AS score, p.seat AS seat
         FROM game_players p LEFT JOIN user_nums un ON un.user_id = p.user_id WHERE p.game_id = ? ORDER BY p.seat`,
      g.id,
    );
    let forfeitSeat: number | null = null;
    try {
      const result = g.result_json ? (JSON.parse(g.result_json) as { forfeit?: number }) : null;
      forfeitSeat = typeof result?.forfeit === "number" ? result.forfeit : null;
    } catch {
      forfeitSeat = null;
    }
    out.push({
      id: g.id,
      num: g.num,
      rated: g.rated === 1,
      players: options.players,
      seats: seats.map((x) => ({ name: x.name, num: x.num, rank: x.rank, score: x.score })),
      reason: g.reason ?? "completed",
      forfeit: forfeitSeat === null ? null : (seats.find((x) => x.seat === forfeitSeat)?.name ?? null),
      ended_at: g.ended_at,
      expansion: options.expansion === true,
      organizations: options.organizations === true,
      solo: options.players === 1,
    });
  }
  return out;
}

export async function countEndedGames(db: Db): Promise<number> {
  const row = (await db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM games WHERE status = 'finished' AND ${NOT_SANDBOX}`))[0];
  return row?.n ?? 0;
}

export interface LeaderRow {
  user_id: string;
  /** the player's number, in the address of their profile */
  num: number | null;
  name: string;
  rating: number;
  games: number;
}

export interface PlayerRow {
  user_id: string;
  num: number | null;
  name: string;
  /** 0 until the first rated game */
  rating: number;
  /** rated games that counted */
  rated_games: number;
  /** every game the player sat in that has started */
  games: number;
  joined: number;
  /** the latest of: signing up, the last login, and the last game the player sat in (when it ended, else started, else was made); the site keeps no other trace */
  last_active: number;
}

/** All registered players (guests are left out), by name; `q` keeps the names that contain it. */
export async function allPlayers(db: Db, q = "", limit = 500): Promise<PlayerRow[]> {
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  return db.all<PlayerRow>(
    `SELECT u.id AS user_id, un.num AS num, u.name, COALESCE(r.rating, 0) AS rating, COALESCE(r.games, 0) AS rated_games,
       (SELECT COUNT(*) FROM game_players gp JOIN games g ON g.id = gp.game_id
         WHERE gp.user_id = u.id AND g.status IN ('playing', 'finished')) AS games,
       u.created_at AS joined,
       MAX(u.created_at,
         COALESCE((SELECT MAX(s.created_at) FROM sessions s WHERE s.user_id = u.id), 0),
         COALESCE((SELECT MAX(COALESCE(g.ended_at, g.started_at, g.created_at)) FROM game_players gp JOIN games g ON g.id = gp.game_id
                    WHERE gp.user_id = u.id), 0)) AS last_active
     FROM users u LEFT JOIN ratings r ON r.user_id = u.id LEFT JOIN user_nums un ON un.user_id = u.id
     WHERE u.is_guest = 0 AND u.name LIKE ? ESCAPE '\\' ORDER BY u.name COLLATE NOCASE LIMIT ?`,
    like,
    limit,
  );
}

export interface HistoryRow {
  game_id: string;
  rating_before: number;
  rating_after: number;
  rank: number;
  at: number;
}

export interface RecentGame {
  id: string;
  /** the number of the game, in the address of its page */
  num: number | null;
  status: string;
  rated_counted: number;
  reason: string | null;
  ended_at: number | null;
  rank: number | null;
  score: number | null;
  options_json: string;
}

export async function lobbyGames(db: Db, limit = 50): Promise<LobbyGame[]> {
  const games = await db.all<{ id: string; num: number | null; rated: number; options_json: string; clock_json: string }>(
    `SELECT g.id, gn.num, g.rated, g.options_json, g.clock_json FROM games g LEFT JOIN game_nums gn ON gn.game_id = g.id
      WHERE g.status = 'lobby' ORDER BY g.created_at DESC LIMIT ?`,
    limit,
  );
  const out: LobbyGame[] = [];
  for (const g of games) {
    const seats = await seatsOf(db, g.id);
    const options = JSON.parse(g.options_json) as { players: number; promo_cards?: boolean; expansion?: boolean; organizations?: boolean };
    out.push({
      id: g.id,
      num: g.num,
      rated: g.rated === 1,
      players: options.players,
      seats,
      clock: describeClock(g.clock_json),
      host: seats[0] ?? { name: "?", num: null },
      promo: options.promo_cards === true,
      expansion: options.expansion === true,
      organizations: options.organizations === true,
      solo: options.players === 1,
      mode: clockMode(g.clock_json),
    });
  }
  return out.filter((g) => g.seats.length < g.players);
}

/** A length of time in words for the lobby: "5 min", "1 min 30 s", "3 days", "9 h". */
export function spanText(ms: number): string {
  const s = Math.round(ms / 1000);
  const parts: string[] = [];
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) parts.push(`${d} day${d === 1 ? "" : "s"}`);
  if (h > 0) parts.push(`${h} h`);
  if (m > 0) parts.push(`${m} min`);
  if (sec > 0) parts.push(`${sec} s`);
  return parts.join(" ") || "0 s";
}

/** Real time (minutes), turn-based (a day or more for the start time) or no clock. */
export function clockMode(json: string): "realtime" | "turnbased" | "none" {
  const c = JSON.parse(json) as { kind: string; ms?: number; initialMs?: number };
  if (c.kind === "per_turn") return (c.ms ?? 0) >= 86_400_000 ? "turnbased" : "realtime";
  if (c.kind === "bank") return (c.initialMs ?? 0) >= 86_400_000 ? "turnbased" : "realtime";
  return "none";
}

export interface LobbyFilter {
  players?: string;
  rated?: string;
  expansion?: string;
  mode?: string;
}

/** The open games that match the lobby's filter ("" or "any" is no filter on that point). */
export function filterLobby(games: LobbyGame[], f: LobbyFilter): LobbyGame[] {
  const on = (v: string | undefined): v is string => v !== undefined && v !== "" && v !== "any";
  return games.filter(
    (g) =>
      (!on(f.players) || String(g.players) === f.players) &&
      (!on(f.rated) || (f.rated === "rated") === g.rated) &&
      (!on(f.expansion) || (f.expansion === "yes") === g.expansion) &&
      (!on(f.mode) || g.mode === f.mode),
  );
}

export function describeClock(json: string): string {
  const c = JSON.parse(json) as { kind: string; ms?: number; initialMs?: number; incrementMs?: number };
  if (c.kind === "per_turn") return `${Math.round((c.ms ?? 0) / 3_600_000)} h per turn`;
  if (c.kind === "bank") return `${spanText(c.initialMs ?? 0)} + ${spanText(c.incrementMs ?? 0)} per turn`;
  return "no clock";
}

/** The rows of a ranking on one page of the leaderboards. */
export const LEADERBOARD_PAGE_SIZE = 25;

const likeOf = (name: string): string => `%${name.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** The rated players, best first. `name` keeps the names that contain it (any case); `minGames` keeps those with that many rated games or more. `offset` skips
 * the players of the earlier pages. */
export function leaderboard(db: Db, limit = LEADERBOARD_PAGE_SIZE, name = "", minGames = 0, offset = 0): Promise<LeaderRow[]> {
  return db.all<LeaderRow>(
    `SELECT r.user_id, un.num AS num, u.name, r.rating, r.games FROM ratings r JOIN users u ON u.id = r.user_id
       LEFT JOIN user_nums un ON un.user_id = r.user_id
     WHERE u.is_guest = 0 AND u.name LIKE ? ESCAPE '\\' AND r.games >= ? ORDER BY r.rating DESC, r.games DESC, u.id ASC LIMIT ? OFFSET ?`,
    likeOf(name),
    Math.max(0, Math.floor(minGames)),
    limit,
    Math.max(0, Math.floor(offset)),
  );
}

/** How many players the same filter finds (for the number of pages). */
export async function leaderboardCount(db: Db, name = "", minGames = 0): Promise<number> {
  const rows = await db.all<{ n: number }>(
    `SELECT COUNT(*) AS n FROM ratings r JOIN users u ON u.id = r.user_id WHERE u.is_guest = 0 AND u.name LIKE ? ESCAPE '\\' AND r.games >= ?`,
    likeOf(name),
    Math.max(0, Math.floor(minGames)),
  );
  return rows[0]?.n ?? 0;
}

/** The page of a list that is wanted (from 1) and the number of pages; a page past the last is the last. */
export function pageOf(total: number, wanted: unknown, size: number): { page: number; pages: number; offset: number } {
  const pages = Math.max(1, Math.ceil(total / size));
  const n = Math.floor(Number(wanted));
  const page = Math.min(Math.max(1, Number.isFinite(n) ? n : 1), pages);
  return { page, pages, offset: (page - 1) * size };
}

export interface FinishedGame {
  rank: number | null;
  score: number | null;
  rated_counted: number;
  options_json: string;
}

export interface BucketStats {
  games: number;
  wins: number;
}

export interface ProfileStats {
  games: number;
  wins: number;
  /** wins / games as a percentage, null with no game */
  winRate: number | null;
  ratedGames: number;
  ratedWins: number;
  avgScore: number | null;
  bestScore: number | null;
  /** by the number of players: "solo", "2", "3", "4" */
  byPlayers: Record<string, BucketStats>;
  expansionGames: number;
  /** with and without the Space Agencies expansion */
  byExpansion: Record<string, BucketStats>;
}

/** The numbers of the profile page from a player's finished games. Sandbox games are practice and do not count. */
export function computeStats(rows: FinishedGame[]): ProfileStats {
  const byPlayers: Record<string, BucketStats> = {};
  let games = 0;
  let wins = 0;
  let ratedGames = 0;
  let ratedWins = 0;
  let expansionGames = 0;
  const byExpansion: Record<string, BucketStats> = {};
  const scores: number[] = [];
  for (const r of rows) {
    const o = JSON.parse(r.options_json) as { players: number; sandbox?: boolean; expansion?: boolean };
    if (o.sandbox === true) continue;
    const won = r.rank === 1;
    games += 1;
    if (won) wins += 1;
    if (r.rated_counted === 1) {
      ratedGames += 1;
      if (won) ratedWins += 1;
    }
    if (o.expansion === true) expansionGames += 1;
    const eKey = o.expansion === true ? "with" : "without";
    const eBucket = byExpansion[eKey] ?? { games: 0, wins: 0 };
    eBucket.games += 1;
    if (won) eBucket.wins += 1;
    byExpansion[eKey] = eBucket;
    if (r.score !== null) scores.push(r.score);
    const key = o.players === 1 ? "solo" : String(o.players);
    const bucket = byPlayers[key] ?? { games: 0, wins: 0 };
    bucket.games += 1;
    if (won) bucket.wins += 1;
    byPlayers[key] = bucket;
  }
  return {
    games,
    wins,
    winRate: games === 0 ? null : Math.round((wins / games) * 100),
    ratedGames,
    ratedWins,
    avgScore: scores.length === 0 ? null : Math.round(scores.reduce((a, b) => a + b, 0) / scores.length),
    bestScore: scores.length === 0 ? null : Math.max(...scores),
    byPlayers,
    expansionGames,
    byExpansion,
  };
}

/** The games of the history of a profile on one page. */
export const HISTORY_PAGE_SIZE = 10;

/** `page` (from 1) is the page of the game history that is wanted, `HISTORY_PAGE_SIZE` games a page, the newest first. A page past the last is the last. */
export async function profile(db: Db, userId: string, page = 1) {
  const user = (
    await db.all<{ id: string; name: string; is_guest: number; created_at: number }>(
      "SELECT id, name, is_guest, created_at FROM users WHERE id = ?",
      userId,
    )
  )[0];
  if (user === undefined) return null;
  const rating = (await db.all<{ rating: number; games: number }>("SELECT rating, games FROM ratings WHERE user_id = ?", userId))[0];
  const history = await db.all<HistoryRow>(
    "SELECT game_id, rating_before, rating_after, rank, at FROM rating_history WHERE user_id = ? ORDER BY at DESC LIMIT 50",
    userId,
  );
  const total =
    (
      await db.all<{ n: number }>(
        "SELECT COUNT(*) AS n FROM game_players p JOIN games g ON g.id = p.game_id WHERE p.user_id = ? AND g.status IN ('finished', 'playing')",
        userId,
      )
    )[0]?.n ?? 0;
  const pages = Math.max(1, Math.ceil(total / HISTORY_PAGE_SIZE));
  const shown = Math.min(Math.max(1, Math.floor(page) || 1), pages);
  const recent = await db.all<RecentGame>(
    `SELECT g.id, gn.num, g.status, g.rated_counted, g.reason, g.ended_at, p.rank, p.score, g.options_json
     FROM game_players p JOIN games g ON g.id = p.game_id LEFT JOIN game_nums gn ON gn.game_id = g.id WHERE p.user_id = ? AND g.status IN ('finished', 'playing')
     ORDER BY g.created_at DESC, g.id DESC LIMIT ? OFFSET ?`,
    userId,
    HISTORY_PAGE_SIZE,
    (shown - 1) * HISTORY_PAGE_SIZE,
  );
  // the rating change of each game on this page (the `history` above is only the latest 50 rated games, for the chart)
  const pageRatings =
    recent.length === 0
      ? []
      : await db.all<HistoryRow>(
          `SELECT game_id, rating_before, rating_after, rank, at FROM rating_history WHERE user_id = ? AND game_id IN (${recent.map(() => "?").join(", ")})`,
          userId,
          ...recent.map((g) => g.id),
        );
  // everybody who sat at the tables of this page, with the score and the rank, for the game history
  const pagePlayers =
    recent.length === 0
      ? []
      : await db.all<TablePlayer>(
          `SELECT p.game_id, p.seat, p.user_id, p.name, un.num AS num, p.score, p.rank
           FROM game_players p LEFT JOIN user_nums un ON un.user_id = p.user_id
           WHERE p.game_id IN (${recent.map(() => "?").join(", ")}) ORDER BY p.game_id, p.seat`,
          ...recent.map((g) => g.id),
        );
  const finished = await db.all<FinishedGame>(
    `SELECT p.rank, p.score, g.rated_counted, g.options_json
     FROM game_players p JOIN games g ON g.id = p.game_id WHERE p.user_id = ? AND g.status = 'finished' AND g.reason = 'completed'
     ORDER BY g.created_at DESC LIMIT 1000`,
    userId,
  );
  const ratings = history.map((h) => h.rating_after);
  const peak = Math.max(rating?.rating ?? 0, ...ratings);
  return {
    user,
    rating: rating ?? null,
    history,
    recent,
    pageRatings,
    pagePlayers,
    page: shown,
    pages,
    totalGames: total,
    stats: computeStats(finished),
    peak,
  };
}

/** A player at a table of the game history: who, and how the game went for them (rank and score are null while the game is on). */
export interface TablePlayer {
  game_id: string;
  seat: number;
  user_id: string;
  name: string;
  num: number | null;
  score: number | null;
  rank: number | null;
}

/** The time that must pass between two games that the same player creates (a second press of the button must not make a second game). */
export const CREATE_GAP_MS = 15_000;

/** Did this player create a game (sit in seat 0 of a new game) in the last moments? */
export async function createdRecently(db: Db, userId: string, now: number): Promise<boolean> {
  const rows = await db.all<{ n: number }>(
    "SELECT COUNT(*) AS n FROM games g JOIN game_players p ON p.game_id = g.id WHERE p.user_id = ? AND p.seat = 0 AND g.created_at > ?",
    userId,
    now - CREATE_GAP_MS,
  );
  return (rows[0]?.n ?? 0) > 0;
}

export interface GameRatingChange {
  user_id: string;
  name: string;
  rating_before: number;
  rating_after: number;
  rank: number;
}

/** The rating change of each player of a game that was rated (empty when it was not, or when the ratings are not written yet). */
export function gameRatingChanges(db: Db, gameId: string): Promise<GameRatingChange[]> {
  return db.all<GameRatingChange>(
    `SELECT h.user_id, u.name, h.rating_before, h.rating_after, h.rank FROM rating_history h JOIN users u ON u.id = h.user_id
     WHERE h.game_id = ? ORDER BY h.rank, u.name`,
    gameId,
  );
}

/** The players of the finished games that match a filter, with the counters of the engine (lib/stats.ts averages them). Only games played to their end are stored. */
export async function statRows(db: Db, filter: StatFilter): Promise<StatRow[]> {
  const where: string[] = [];
  const values: unknown[] = [];
  if (filter.players !== null) {
    where.push("s.players = ?");
    values.push(filter.players);
  }
  if (filter.expansion !== null) {
    where.push("s.expansion = ?");
    values.push(filter.expansion ? 1 : 0);
  }
  if (filter.rated !== null) {
    where.push("s.rated = ?");
    values.push(filter.rated ? 1 : 0);
  }
  const rows = await db.all<{
    game_id: string;
    seat: number;
    user_id: string;
    players: number;
    rated: number;
    expansion: number;
    rank: number;
    won: number;
    score: number;
    org: string | null;
    org_offered_json: string;
    species_json: string;
    counters_json: string;
    elo: number | null;
  }>(
    `SELECT s.game_id, s.seat, s.user_id, s.players, s.rated, s.expansion, s.rank, s.won, s.score, s.org, s.org_offered_json, s.species_json,
            s.counters_json, h.rating_after - h.rating_before AS elo
       FROM game_stats s LEFT JOIN rating_history h ON h.game_id = s.game_id AND h.user_id = s.user_id
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}`,
    ...values,
  );
  return rows.map((r) => ({
    gameId: r.game_id,
    seat: r.seat,
    userId: r.user_id,
    players: r.players,
    rated: r.rated === 1,
    expansion: r.expansion === 1,
    rank: r.rank,
    won: r.won === 1,
    score: r.score,
    org: r.org,
    orgOffered: JSON.parse(r.org_offered_json) as string[],
    species: JSON.parse(r.species_json) as string[],
    counters: JSON.parse(r.counters_json) as Record<string, number>,
    eloDelta: r.rated === 1 ? r.elo : null,
  }));
}

/** The statistics of the players of one finished game (empty until the Worker has stored them, and for a game that was not played to its end). */
export async function gameStatRows(db: Db, gameId: string): Promise<{ seat: number; counters: Record<string, number> }[]> {
  const rows = await db.all<{ seat: number; counters_json: string }>(
    "SELECT seat, counters_json FROM game_stats WHERE game_id = ? ORDER BY seat",
    gameId,
  );
  return rows.map((r) => ({ seat: r.seat, counters: JSON.parse(r.counters_json) as Record<string, number> }));
}

export interface SoloScore {
  game_id: string;
  /** the number of the game, in the address of its page */
  num: number | null;
  user_id: string;
  /** the player's number */
  user_num: number | null;
  name: string;
  registered: boolean;
  score: number;
  /** the final score of the rival in that game */
  rival: number | null;
  difficulty: number;
  expansion: boolean;
  ended_at: number;
}

export interface SoloFilter {
  /** the rival difficulty (gold stars, 1 to 5), or null for any */
  difficulty: number | null;
  expansion: boolean | null;
}

function soloWhere(filter: SoloFilter): { where: string[]; values: unknown[] } {
  const where = [
    "g.status = 'finished'",
    "g.reason = 'completed'",
    "json_extract(g.options_json, '$.players') = 1",
    "COALESCE(json_extract(g.options_json, '$.sandbox'), 0) = 0",
    "NOT EXISTS (SELECT 1 FROM seeded_games c WHERE c.game_id = g.id)", // a seed chosen by the player: the cards can be known
  ];
  const values: unknown[] = [];
  if (filter.difficulty !== null) {
    where.push("COALESCE(json_extract(g.options_json, '$.difficulty'), 3) = ?");
    values.push(filter.difficulty);
  }
  if (filter.expansion !== null) {
    where.push("COALESCE(json_extract(g.options_json, '$.expansion'), 0) = ?");
    values.push(filter.expansion ? 1 : 0);
  }
  return { where, values };
}

/** How many solo scores a filter finds (for the number of pages). */
export async function soloCount(db: Db, filter: SoloFilter): Promise<number> {
  const { where, values } = soloWhere(filter);
  const rows = await db.all<{ n: number }>(
    `SELECT COUNT(*) AS n FROM games g JOIN game_players p ON p.game_id = g.id AND p.seat = 0 WHERE ${where.join(" AND ")} AND p.score IS NOT NULL`,
    ...values,
  );
  return rows[0]?.n ?? 0;
}

/** The best final scores of solo games that were played to their end (no sandbox game), highest first; `offset` skips the scores of the earlier pages. */
export async function soloScores(db: Db, filter: SoloFilter, limit = LEADERBOARD_PAGE_SIZE, offset = 0): Promise<SoloScore[]> {
  const { where, values } = soloWhere(filter);
  const rows = await db.all<{
    game_id: string;
    num: number | null;
    user_id: string;
    user_num: number | null;
    name: string;
    registered: number;
    score: number;
    rival: number | null;
    difficulty: number;
    expansion: number;
    ended_at: number | null;
  }>(
    `SELECT g.id AS game_id, gn.num AS num, p.user_id, un.num AS user_num, p.name, p.registered, p.score,
            json_extract(g.result_json, '$.finalScores[1].total') AS rival,
            COALESCE(json_extract(g.options_json, '$.difficulty'), 3) AS difficulty,
            COALESCE(json_extract(g.options_json, '$.expansion'), 0) AS expansion,
            g.ended_at
       FROM games g JOIN game_players p ON p.game_id = g.id AND p.seat = 0
       LEFT JOIN game_nums gn ON gn.game_id = g.id LEFT JOIN user_nums un ON un.user_id = p.user_id
      WHERE ${where.join(" AND ")} AND p.score IS NOT NULL
      ORDER BY p.score DESC, g.ended_at ASC, g.id ASC
      LIMIT ? OFFSET ?`,
    ...values,
    limit,
    Math.max(0, Math.floor(offset)),
  );
  return rows.map((r) => ({
    game_id: r.game_id,
    num: r.num,
    user_id: r.user_id,
    user_num: r.user_num,
    name: r.name,
    registered: r.registered === 1,
    score: r.score,
    rival: r.rival,
    difficulty: Number(r.difficulty),
    expansion: Number(r.expansion) === 1,
    ended_at: r.ended_at ?? 0,
  }));
}

export interface BotMatch {
  games: number;
  agent_score: number;
  bot_score: number;
  win_rate: number;
}

export interface BotVersion {
  version: string;
  created: string;
  rules_version: string;
  parent: string | null;
  players: number;
  training: Record<string, number | string>;
  evaluation: Record<string, BotMatch>;
  approved: boolean;
  live: boolean;
  note: string | null;
}

/** The versions of the AI model, newest first: what each is and how it played in the offline matches (services/ai, published by its publish tool). */
export async function botVersions(db: Db): Promise<BotVersion[]> {
  const rows = await db.all<{
    version: string;
    created: string;
    rules_version: string;
    parent: string | null;
    players: number;
    training_json: string;
    evaluation_json: string;
    approved: number;
    live: number;
    note: string | null;
  }>(
    "SELECT version, created, rules_version, parent, players, training_json, evaluation_json, approved, live, note FROM bot_versions ORDER BY version DESC",
  );
  return rows.map((r) => ({
    version: r.version,
    created: r.created,
    rules_version: r.rules_version,
    parent: r.parent,
    players: r.players,
    training: JSON.parse(r.training_json) as Record<string, number | string>,
    evaluation: JSON.parse(r.evaluation_json) as Record<string, BotMatch>,
    approved: r.approved === 1,
    live: r.live === 1,
    note: r.note,
  }));
}
