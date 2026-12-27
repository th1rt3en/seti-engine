// The game room: one game's lifecycle (lobby, play, end), its clock, its action log and what each player may see.
// It holds no rules (CLAUDE.md rule 5): every move goes to the engine service, and every view comes from the engine's projection.
// The Durable Object (gameRoom.ts) is a thin adapter around this class; everything here is testable without Cloudflare.
import type { GameState, Options, View } from "@seti/protocol";
import { type Archive, type ReplayFile, gamePath, replayOf } from "./archive.js";
import type { Identity } from "./auth.js";
import * as clocks from "./clock.js";
import type { Action, Engine, GameStats } from "./engine.js";
import { IllegalAction } from "./engine.js";
import { type PublicEntry, publicEntry } from "./publicLog.js";
import { shuffledSeats } from "./seating.js";
import { Throttle } from "./throttle.js";

export type Status = "lobby" | "playing" | "finished" | "cancelled";
export type EndReason = "completed" | "resigned" | "timeout" | "kicked";

/** Games of this many players or more are not ended by a clock: a player whose clock is negative can be kicked (decision D24). */
export const KICK_FROM_PLAYERS = 3;

/** The standing of a game in progress that anybody may see (the points are public; the hands and the decks are not part of it). */
export interface Progress {
  round: number;
  turn: number;
  /** The score of each seat, in the order of the seats. */
  scores: number[];
  /** The score of the rival of a solo game. */
  rival?: number;
  actions: number;
}

export interface Meta {
  id: string;
  status: Status;
  options: Options;
  clock: clocks.ClockSettings;
  rated: boolean;
  seats: (Identity | null)[];
  /** The id of the host: the player who created the lobby, or the player who has been in it the longest after the host left (decision D27). */
  host: string;
  /** The ids of the players in the lobby, in the order they joined. */
  joined: string[];
  createdAt: number;
  startedAt?: number;
  /** The host chose the seed of the game when making it. */
  seedChosen?: boolean;
  /** "exact": the random state of the game is kept whole (the engine writes it as a string). Games made before that have no value here: JavaScript rounded their random state. */
  rng?: "exact";
  endedAt?: number;
  result?: Result;
  /** Set when the host added an AI model to the lobby: they agreed that the game is collected and used for training. Such a game is never rated. */
  consent?: { by: string; at: number };
  /** The host's invitations of the lobby: a seat held for a registered player until they answer. A declined one stays on the seat until the host acts. */
  invites?: Invite[];
}

export interface Invite {
  seat: number;
  /** The invited player. */
  id: string;
  name: string;
  num?: number;
  status: "pending" | "declined";
  at: number;
}

export interface LogEntry {
  seq: number;
  seat: number;
  action: Action;
  at: number;
  /** What the engine reported for this action (the replay shows them). */
  events: Record<string, unknown>[];
}

export interface RankedSeat {
  seat: number;
  /** 1 is the best; equal ranks are a tie. */
  rank: number;
  score: number;
}

export interface Result {
  reason: EndReason;
  /** The seat that resigned or timed out. */
  forfeit?: number;
  ranking: RankedSeat[];
  winners: number[];
  /** The engine's final score rows (completed games only). */
  finalScores: unknown[];
}

export interface GameRecord {
  meta: Meta;
  result: Result;
  actions: number;
  /** True when the result counts for the ratings. */
  rated: boolean;
}

export interface Store {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  /** Values of the keys with this prefix, in key order. */
  list<T>(prefix: string): Promise<T[]>;
  /** Delete one key. */
  delete(key: string): Promise<void>;
  /** Delete everything the game stored. */
  clear(): Promise<void>;
}

export interface ResultSink {
  /** The game exists (it is in its lobby) or its seats changed: the lobby page lists such games. */
  recordLobby(meta: Meta): Promise<void>;
  /** The lobby was emptied and destroyed: forget it. */
  removeLobby(id: string): Promise<void>;
  recordStart(meta: Meta): Promise<void>;
  recordEnd(rec: GameRecord, log: LogEntry[]): Promise<void>;
  /** An administrator cancelled a game that was being played: it ends without a result, and no rating changes. */
  recordCancelled(meta: Meta): Promise<void>;
  /** The number of the table (the address of its page), for the name of the archive file. */
  gameNum?(id: string): Promise<number | null>;
  /** The statistics of a game that was played to its end (the sink may leave them out). */
  recordStats?(meta: Meta, result: Result, stats: GameStats): Promise<void>;
}

/** What the AI service is asked, and what it answers (services/ai/src/seti_ai/server.py). The service keeps nothing: the whole game comes with the request. */
export interface BotRequest {
  model: string;
  options: Options;
  actions: Action[];
  seat: number;
  /** The rest of the turn that the service planned earlier for this seat (it replans when the game went another way). */
  plan: Action[];
}
export interface BotReply {
  action: Action;
  plan: Action[];
}
export interface BotClient {
  /** Throws when the service is not reachable or has no such model. */
  move(req: BotRequest): Promise<BotReply>;
}

/** The AI model plays games of this many players only (the first versions are trained for two). */
export const BOT_PLAYERS = 2;

/** The AI is asked again this long after a failure. */
export const BOT_RETRY_MS = 10_000;
/** A request to the AI that fails is made again after twice as long each time (10 s, 20 s, 40 s ...), BOT_RETRY_TRIES times; after that the service is taken
 * for broken and asked again only after BOT_RETRY_MAX_MS (a game that the service cannot replay was asked every 10 seconds, all day). */
export const BOT_RETRY_TRIES = 5;
export const BOT_RETRY_MAX_MS = 12 * 60 * 60_000;
export const botId = (model: string, n: number): string => `bot:${model}:${n}`;

export interface Deps {
  store: Store;
  /** The AI service; without it no AI can be added to a lobby. */
  bot?: BotClient;
  engine: Engine;
  sink: ResultSink;
  /** Where every game is logged for replays (decision D25). */
  archive: Archive;
  now(): number;
  newSeed(): number;
  /** The open connections (a hibernating Durable Object rebuilds them from its sockets). */
  connections(): Connection[];
  /** Ask for `onAlarm` to be called at that time (null cancels). */
  setAlarm(at: number | null): Promise<void>;
  /** Keep the object alive until this work is done (the Durable Object passes it to `waitUntil`). */
  defer?(work: Promise<unknown>): void;
}

export type ServerMessage =
  | {
      t: "lobby";
      status: Status;
      /** The seat of the host, the seat of this connection (null: not seated) and whether every seat is taken: the host may then start the game. */
      hostSeat: number;
      you: number | null;
      full: boolean;
      /** The settings of the game (the seed is not part of them). */
      options: Options;
      /** The host chose the seed of the game (it is not told). */
      seeded: boolean;
      seats: ({ name: string; num?: number; bot?: true } | null)[];
      /** Seat by seat: the player that the host has invited to the seat (null: no invitation). A seat with an invitation is still free. */
      invites: ({ name: string; num?: number; status: "pending" | "declined" } | null)[];
      host: string | null;
      rated: boolean;
      clock: clocks.ClockSettings;
    }
  /** `nums` are the players' numbers (null for an AI, or a game that started before they existed), seat by seat like `names`. */
  | { t: "view"; seq: number; status: Status; view: View; names: string[]; nums: (number | null)[]; remaining: (number | null)[] | null }
  | { t: "error"; code: string; message: string; legal?: Action[] }
  /** The moves made so far, for the log beside the board: all of them on connecting (`from` is 0), then each new one. */
  | { t: "log"; from: number; entries: PublicEntry[] }
  | { t: "ended"; result: Result }
  /** The answer to a preview request: what the move would change for the player (null when it cannot be told). */
  | { t: "preview"; id: number; changes: Record<string, number> | null }
  /** An administrator cancelled the game (no result, no rating changes). */
  | { t: "cancelled" }
  /** The chat of the table: the last lines on connecting (`replace`), then each new line. */
  | { t: "chat"; entries: ChatEntry[]; replace?: boolean }
  /** The proposal to take back moves that waits for an answer (null: none), and when this player may propose again (null: now). */
  | {
      t: "undo";
      proposal: { seat: number; name: string; count: number; accepted: number[]; total: number } | null;
      until: number | null;
      allowed: boolean;
    };

/** A line of the chat of a table. `seat` is null for somebody who is not a player of the game (a spectator, or a player of a lobby who has not got a seat). */
export interface ChatEntry {
  /** The number of the line in the chat of this table, from 1. */
  n: number;
  name: string;
  seat: number | null;
  /** The number of the player (the address of their profile), when they have one. */
  num?: number;
  text: string;
  at: number;
}

/** The chat keeps the last lines of a table, in the room (not in a database, and not in the archive); it goes with the table. */
export const CHAT_KEEP = 100;

/** A proposal to take back moves asks for 1 to this many, and a player can make one this often. */
export const UNDO_MAX = 10;
export const UNDO_COOLDOWN_MS = 5 * 60_000;
interface UndoProposal {
  seat: number;
  name: string;
  count: number;
  accepted: number[];
  /** The number of actions of the game when it was proposed: a move made since makes the proposal stale. */
  logcount: number;
}
export const CHAT_MAX_CHARS = 300;
/** One line from one person in this many milliseconds. */
export const CHAT_GAP_MS = 1000;

export interface Connection {
  id: string;
  /** The id of the player on this connection, or null for a spectator. Its seat is looked up when a view is sent, because the seats are drawn when the game starts. */
  who: string | null;
  send(msg: ServerMessage): void;
}

export type SubmitResult = { ok: true } | { ok: false; code: string; message: string; legal?: Action[] };

/** How many moves of the log go in one message to a connecting client. */
const LOG_CHUNK = 40;
const logKey = (seq: number): string => `log:${String(seq).padStart(7, "0")}`;

/** The player the engine waits for (the same rule as the engine's `to_act`). */
export function toAct(state: GameState): number | null {
  if (state.phase === "finished") return null;
  const first = state.pending[0];
  if (first) return first.player;
  return state.phase === "play" ? state.current_player : null;
}

/** Every seat the engine waits for: the player to act, or in the simultaneous setup (EXP-ORG-14) every player who has not locked in yet. */
export function actors(state: GameState): number[] {
  if (state.phase === "finished") return [];
  if (state.pending[0]?.kind === "setup_choice") return state.pending.filter((d) => d.kind === "setup_choice").map((d) => d.player);
  const seat = toAct(state);
  return seat === null ? [] : [seat];
}

interface ArchiveProgress {
  /** How many actions the file written last held (the file is written again every ARCHIVE_EVERY actions). */
  actions: number;
  /** The file was written once at least. */
  header?: boolean;
  done: boolean;
  /** The number of the table, once known. */
  table?: number;
  /** Failed writes of the end of the game in a row (kept in storage: the object is evicted between the tries, so a counter in memory would start again every time). */
  failures?: number | undefined;
}

/** A finished game whose archive write failed is tried again after this long, twice as long after each next failure, up to ARCHIVE_RETRY_MAX_MS. Each try reads the
 *  whole log (one row per action): a service that answered 503 for a day made every such game read its log every minute, which was nearly all of the rows read. */
const ARCHIVE_RETRY_MS = 60_000;
export const ARCHIVE_RETRY_MAX_MS = 6 * 60 * 60_000;
/** A game in progress is written to the archive again after this many new actions (the whole game is one file). */
export const ARCHIVE_EVERY = 20;

/** A player of a lobby who has had no open connection for LOBBY_GRACE_MS has left (decision D27a). The time is long because a phone closes the connection
 *  when it is locked. The room sleeps in between: the runtime answers the pings (gameRoom.ts), and the alarm rings when the next player can be due. */
export const LOBBY_GRACE_MS = 30 * 60_000;

/** A move as text, whatever the order of its keys: the engine does not look at the order, so a comparison must not either. */
function moveText(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(moveText).join(",")}]`;
  if (typeof v !== "object" || v === null) return JSON.stringify(v) ?? "null";
  return `{${Object.entries(v)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, x]) => `${JSON.stringify(k)}:${moveText(x)}`)
    .join(",")}}`;
}

/** The engine keeps the seed out of a view (projection.py). The room makes sure of it once more, because the seed gives every hidden card away (rule 6). */
function withoutSeed(view: View): View {
  const options = view.state.options as Options | undefined;
  if (!options?.seed) return view;
  return { ...view, state: { ...view.state, options: { ...options, seed: 0 } } };
}

export class GameRoom {
  constructor(private readonly d: Deps) {}

  // Every change of a game runs one at a time: the engine call lets other messages in, and two moves must not both pass the same check.
  private queue: Promise<unknown> = Promise.resolve();
  private archiveQueue: Promise<unknown> = Promise.resolve();

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  // --- lobby ---------------------------------------------------------------------------------------------------------------

  async init(id: string, options: Options, clock: clocks.ClockSettings, rated: boolean, host: Identity): Promise<SubmitResult> {
    if ((await this.d.store.get<Meta>("meta")) !== undefined) return fail("exists", "the game already exists");
    if (rated && (options.players < 2 || options.players > 4)) return fail("not_rateable", "rated games have 2 to 4 players");
    if (rated && !host.registered) return fail("guest", "only registered players can play rated games");
    // a seed chosen by the host (the advanced option of the new game form): only in a friendly game, because whoever knows the seed can work out the hidden cards
    if (options.seed !== undefined && (rated || !Number.isSafeInteger(options.seed) || options.seed < 0))
      return fail("bad_seed", "a seed is a whole number from 0, and only a friendly game can have one");
    const seats: (Identity | null)[] = Array(options.players).fill(null);
    seats[0] = host;
    const meta: Meta = {
      id,
      status: "lobby",
      options,
      clock,
      rated,
      seats,
      host: host.id,
      joined: [host.id],
      createdAt: this.d.now(),
      rng: "exact",
      ...(options.seed === undefined ? {} : { seedChosen: true }),
    };
    await this.d.store.put("meta", meta);
    await this.d.sink.recordLobby(meta);
    if (options.players === 1) await this.start(meta);
    else {
      await this.markSeen(host.id);
      await this.broadcastLobby(meta);
      await this.d.setAlarm(this.d.now() + LOBBY_GRACE_MS + 1);
    }
    return { ok: true };
  }

  join(who: Identity): Promise<SubmitResult & { seat?: number }> {
    return this.serial(() => this.doJoin(who));
  }

  private async doJoin(who: Identity): Promise<SubmitResult & { seat?: number }> {
    const meta = await this.meta();
    if (meta === undefined) return fail("unknown_game", "no such game");
    const seat = meta.seats.findIndex((s) => s?.id === who.id);
    if (seat >= 0) return { ok: true, seat };
    if (meta.status !== "lobby") return fail("started", "the game has already started");
    if (meta.rated && !who.registered) return fail("guest", "only registered players can play rated games");
    // a seat held for an invited player is not free (a declined invitation does not hold it)
    const held = new Set((meta.invites ?? []).filter((i) => i.status === "pending").map((i) => i.seat));
    const free = meta.seats.findIndex((s, i) => s === null && !held.has(i));
    if (free < 0)
      return fail("full", meta.seats.some((s) => s === null) ? "the free seats are held for invited players" : "the game is full");
    meta.seats[free] = who;
    meta.joined.push(who.id);
    const rest = (meta.invites ?? []).filter((i) => i.seat !== free && i.id !== who.id); // the seat is taken; the player's own invitation is moot
    meta.invites = rest.length > 0 ? rest : undefined;
    await this.markSeen(who.id);
    await this.d.store.put("meta", meta);
    await this.d.sink.recordLobby(meta);
    await this.broadcastLobby(meta); // a full lobby waits for the host to start the game (startGame)
    return { ok: true, seat: free };
  }

  /** The host invites a registered player (`target`, looked up by the Worker) to a free seat; the seat is held until they answer. */
  invite(who: Identity, seat: number, target: { id: string; name: string; num?: number }): Promise<SubmitResult> {
    return this.serial(async () => {
      const meta = await this.meta();
      if (meta === undefined || meta.status !== "lobby") return fail("not_in_lobby", "the game is not in its lobby");
      if (meta.host !== who.id) return fail("not_host", "only the host can invite players");
      if (!Number.isInteger(seat) || seat < 0 || seat >= meta.seats.length || meta.seats[seat] !== null)
        return fail("seat_taken", "that seat is not free");
      if (meta.seats.some((s) => s?.id === target.id)) return fail("already_seated", `${target.name} is already in this game`);
      const mine = (meta.invites ?? []).find((i) => i.id === target.id && i.status === "pending");
      if (mine !== undefined) return fail("already_invited", `${target.name} has already been invited`);
      const kept = (meta.invites ?? []).filter((i) => i.seat !== seat && i.id !== target.id);
      meta.invites = [
        ...kept,
        {
          seat,
          id: target.id,
          name: target.name,
          ...(target.num === undefined ? {} : { num: target.num }),
          status: "pending",
          at: this.d.now(),
        },
      ];
      return this.saveInvites(meta);
    });
  }

  /** The invited player accepts: they take the seat that was held for them. */
  acceptInvite(who: Identity): Promise<SubmitResult & { seat?: number }> {
    return this.serial(async () => {
      const meta = await this.meta();
      if (meta === undefined || meta.status !== "lobby") return fail("not_in_lobby", "the game is not in its lobby any more");
      const inv = (meta.invites ?? []).find((i) => i.id === who.id && i.status === "pending");
      if (inv === undefined) return fail("no_invite", "you have no invitation to this game");
      if (meta.seats[inv.seat] !== null) return fail("seat_taken", "that seat is not free any more");
      meta.seats[inv.seat] = who;
      meta.joined.push(who.id);
      meta.invites = (meta.invites ?? []).filter((i) => i.id !== who.id);
      await this.markSeen(who.id);
      const out = await this.saveInvites(meta);
      return out.ok ? { ok: true, seat: inv.seat } : out;
    });
  }

  /** The invited player declines: the seat shows the refusal until the host invites somebody else or takes the invitation back. */
  declineInvite(who: Identity): Promise<SubmitResult> {
    return this.serial(async () => {
      const meta = await this.meta();
      if (meta === undefined || meta.status !== "lobby") return fail("not_in_lobby", "the game is not in its lobby any more");
      const inv = (meta.invites ?? []).find((i) => i.id === who.id && i.status === "pending");
      if (inv === undefined) return fail("no_invite", "you have no invitation to this game");
      inv.status = "declined";
      return this.saveInvites(meta);
    });
  }

  /** The host takes an invitation back (a pending one, or a declined one that is still shown). */
  cancelInvite(who: Identity, seat: number): Promise<SubmitResult> {
    return this.serial(async () => {
      const meta = await this.meta();
      if (meta === undefined || meta.status !== "lobby") return fail("not_in_lobby", "the game is not in its lobby");
      if (meta.host !== who.id) return fail("not_host", "only the host can cancel an invitation");
      if (!(meta.invites ?? []).some((i) => i.seat === seat)) return fail("no_invite", "that seat has no invitation");
      meta.invites = (meta.invites ?? []).filter((i) => i.seat !== seat);
      return this.saveInvites(meta);
    });
  }

  private async saveInvites(meta: Meta): Promise<SubmitResult> {
    if (meta.invites?.length === 0) meta.invites = undefined;
    await this.d.store.put("meta", meta);
    await this.d.sink.recordLobby(meta);
    await this.broadcastLobby(meta);
    return { ok: true };
  }

  /** The host starts the game once every seat is taken (the lobby never starts it by itself). */
  startGame(who: Identity): Promise<SubmitResult> {
    return this.serial(async () => {
      const meta = await this.meta();
      if (meta === undefined || meta.status !== "lobby") return fail("not_in_lobby", "the game is not in its lobby");
      if (meta.host !== who.id) return fail("not_host", "only the host can start the game");
      if (meta.seats.some((s) => s === null)) return fail("not_full", "the game starts when every seat is taken");
      const before = structuredClone(meta);
      try {
        await this.start(meta);
      } catch (e) {
        // the engine could not start the game: it stays in its lobby, and the host can try again
        await this.d.store.put("meta", before);
        await this.d.sink.recordLobby(before);
        throw e;
      }
      return { ok: true };
    });
  }

  leave(who: Identity): Promise<SubmitResult> {
    return this.serial(() => this.doLeave(who));
  }

  private async doLeave(who: Identity): Promise<SubmitResult> {
    const meta = await this.meta();
    if (meta === undefined || meta.status !== "lobby") return fail("not_in_lobby", "the game is not in its lobby");
    if (!meta.seats.some((s) => s?.id === who.id)) return fail("not_seated", "you are not in this game");
    await this.removeFromLobby(meta, who.id);
    return { ok: true };
  }

  /**
   * The host adds an AI model to a seat of the lobby. Adding it is the agreement that the game is collected and used for training, so `consent`
   * must be true; such a game is never rated.
   */
  addBot(who: Identity, model: string, consent: boolean): Promise<SubmitResult & { seat?: number }> {
    return this.serial(async () => {
      const meta = await this.meta();
      if (meta === undefined || meta.status !== "lobby") return fail("not_in_lobby", "the game is not in its lobby");
      if (meta.host !== who.id) return fail("not_host", "only the host can add an AI");
      if (!this.d.bot) return fail("no_bot", "no AI is available");
      if (meta.options.players !== BOT_PLAYERS) return fail("players", `the AI can only play games of ${BOT_PLAYERS} players`);
      if (consent !== true) return fail("consent", "adding an AI means the game is collected and used to train it: agree to continue");
      if (typeof model !== "string" || !/^[A-Za-z0-9._-]{1,40}$/.test(model)) return fail("bad_model", "no such model");
      const free = meta.seats.findIndex((s) => s === null);
      if (free < 0) return fail("full", "the game is full");
      const n = meta.seats.filter((s) => s?.bot).length;
      meta.seats[free] = { id: botId(model, n), name: `AI ${model}`, registered: false, bot: { model } };
      meta.rated = false;
      meta.consent ??= { by: who.id, at: this.d.now() };
      await this.d.store.put("meta", meta);
      await this.d.sink.recordLobby(meta);
      await this.broadcastLobby(meta);
      return { ok: true, seat: free };
    });
  }

  removeBot(who: Identity, seat: number): Promise<SubmitResult> {
    return this.serial(async () => {
      const meta = await this.meta();
      if (meta === undefined || meta.status !== "lobby") return fail("not_in_lobby", "the game is not in its lobby");
      if (meta.host !== who.id) return fail("not_host", "only the host can remove an AI");
      if (!Number.isInteger(seat) || !meta.seats[seat]?.bot) return fail("not_bot", "that seat is not an AI");
      meta.seats[seat] = null;
      if (!meta.seats.some((s) => s?.bot)) meta.consent = undefined;
      await this.d.store.put("meta", meta);
      await this.d.sink.recordLobby(meta);
      await this.broadcastLobby(meta);
      return { ok: true };
    });
  }

  /** A player leaves the lobby, or is taken to have left because they stopped answering pings. */
  private async removeFromLobby(meta: Meta, id: string): Promise<boolean> {
    const seat = meta.seats.findIndex((s) => s?.id === id);
    if (seat >= 0) meta.seats[seat] = null;
    meta.joined = meta.joined.filter((j) => j !== id);
    const seen = (await this.d.store.get<Record<string, number>>("seen")) ?? {};
    delete seen[id];
    if (meta.joined.length === 0) {
      // Nobody is left: the lobby is destroyed (decision D27), and a link to it leads nowhere.
      meta.status = "cancelled";
      await this.broadcastLobby(meta);
      await this.d.sink.removeLobby(meta.id);
      await this.d.store.clear();
      this.logCache = null;
      await this.d.setAlarm(null);
      return true;
    }
    // The host left: the player who joined next is the host now.
    if (meta.host === id) meta.host = meta.joined[0] as string;
    await this.d.store.put("meta", meta);
    await this.d.store.put("seen", seen);
    await this.d.sink.recordLobby(meta);
    await this.broadcastLobby(meta);
    return false;
  }

  private async markSeen(id: string): Promise<void> {
    const seen = (await this.d.store.get<Record<string, number>>("seen")) ?? {};
    seen[id] = this.d.now();
    await this.d.store.put("seen", seen);
  }

  /** What the administrator's page needs to know of a game: its state and when something last happened in it (a move, or a player in the lobby). */
  async adminInfo(): Promise<{
    status: Status;
    rated: boolean;
    players: string[];
    createdAt: number;
    lastActivity: number;
    actions: number;
  } | null> {
    const meta = await this.meta();
    if (meta === undefined) return null;
    // the actions are one stored row each: the last one says when the game last moved (the whole log is not read for it)
    const count = (await this.d.store.get<number>("logcount")) ?? 0;
    const lastAction = count > 0 ? await this.d.store.get<LogEntry>(logKey(count - 1)) : undefined;
    const seen = Object.values((await this.d.store.get<Record<string, number>>("seen")) ?? {});
    const last = Math.max(meta.createdAt, meta.startedAt ?? 0, ...seen, lastAction?.at ?? 0);
    return {
      status: meta.status,
      rated: meta.rated,
      players: meta.seats.flatMap((s) => (s === null ? [] : [s.name])),
      createdAt: meta.createdAt,
      lastActivity: last,
      actions: count,
    };
  }

  /** The administrator reads the seed of a game (also while it is played: the seed gives the hidden cards away, so only the administrator's key reaches this). */
  async adminSeed(): Promise<{ status: Status; seed: number | null; seeded: boolean } | null> {
    const meta = await this.meta();
    if (meta === undefined) return null;
    return { status: meta.status, seed: meta.options.seed ?? null, seeded: meta.seedChosen === true };
  }

  /** The last actions of a game that is being played, for the administrator (the page shows what each one was before it takes some back). */
  adminRecent(count = 8): Promise<{ ok: true; total: number; recent: LogEntry[] } | { ok: false; code: string; message: string }> {
    return this.serial(async () => {
      const meta = await this.meta();
      if (meta === undefined || meta.status !== "playing")
        return { ok: false as const, code: "not_playing", message: "the game is not being played" };
      const log = await this.readLog();
      return {
        ok: true as const,
        total: log.length,
        recent: log.slice(-Math.max(1, Math.min(50, Math.floor(count)))).map((e) => ({ ...e, events: [] })),
      };
    });
  }

  /**
   * An administrator takes back the last `count` actions of a game that is being played, whoever made them and whatever they showed: the game is rebuilt
   * from its seed and the actions that stay (the engine replays them), the log loses the others, and every player gets the game as it is now. The
   * clocks are not given back (the time that the taken actions used stays used), and the clock of the player to act runs again from now. A game that is
   * over cannot be taken back: its result and its rating changes are settled.
   */
  adminUndo(count: number): Promise<SubmitResult & { removed?: number; left?: number }> {
    return this.serial(() =>
      this.rewind(count, 200, (removed) => ({
        from: "Administrator",
        text: `An administrator took back the last ${removed} action${removed === 1 ? "" : "s"} of this table.`,
      })),
    );
  }

  /** Take back the last `count` actions (at most `max`) and tell the table with the line that `say` gives. Runs inside the serial queue. */
  private async rewind(
    count: number,
    max: number,
    say: (removed: number) => { from: string; text: string },
  ): Promise<SubmitResult & { removed?: number; left?: number }> {
    {
      const meta = await this.meta();
      if (meta === undefined || meta.status !== "playing") return fail("not_playing", "only a game that is being played can be taken back");
      if (!this.d.engine.replayState) return fail("no_replay", "the engine cannot rebuild the game");
      if (!Number.isInteger(count) || count < 1 || count > max) return fail("bad_count", `take back 1 to ${max} actions`);
      const log = await this.readLog();
      const left = Math.max(0, log.length - count);
      const removed = log.length - left;
      if (removed === 0) return fail("nothing", "the game has no action to take back");
      let state: GameState;
      try {
        state = await this.d.engine.replayState(
          meta.options,
          log.slice(0, left).map((e) => e.action),
          meta.rng === "exact" ? "exact" : "double",
        );
      } catch (e) {
        // nothing was changed: the engine that is running does not know how to rebuild a game (it is older than this Worker) or could not
        return fail(
          "engine",
          `the engine could not rebuild the game (${e instanceof Error ? e.message : "unknown"}): is the engine deployed with /replay/state?`,
        );
      }
      for (let i = left; i < log.length; i++) await this.d.store.delete(logKey(i));
      this.logCache = log.slice(0, left);
      await this.d.store.put("logcount", left);
      await this.d.store.put("state", state);
      this.viewCache = null;
      await this.runClock(meta, state);
      await this.d.store.delete("undo");
      const line = say(removed);
      await this.systemChat(line.text, line.from);
      for (const c of this.d.connections()) await this.sendLog(c, meta);
      await this.broadcastViews();
      await this.broadcastUndo(meta);
      this.archiveSoon(); // the file of the game is written again from the log that is left
      this.botSoon();
      return { ok: true, removed, left };
    }
  }

  /**
   * A player proposes to take back the last `count` actions (1 to UNDO_MAX). Every other human player at the table is asked; when all accept, the game is
   * rebuilt as an administrator's take back does it, and when one denies, nothing changes. A player may propose once in UNDO_COOLDOWN_MS (a proposal that
   * is denied counts). Only in a game of human players, two or more.
   */
  proposeUndo(who: Identity, count: number): Promise<SubmitResult> {
    return this.serial(async () => {
      const meta = await this.meta();
      if (meta === undefined || meta.status !== "playing") return fail("not_playing", "the game is not being played");
      const seat = meta.seats.findIndex((s) => s?.id === who.id);
      if (seat < 0) return fail("not_seated", "you are not a player of this game");
      if (!undoAllowed(meta)) return fail("not_allowed", "a take back can be proposed in a game of human players only");
      if (!Number.isInteger(count) || count < 1 || count > UNDO_MAX) return fail("bad_count", `take back 1 to ${UNDO_MAX} moves`);
      if ((await this.d.store.get<UndoProposal>("undo")) !== undefined) return fail("pending", "a proposal is waiting for an answer");
      const now = this.d.now();
      const cool = (await this.d.store.get<Record<string, number>>("undocool")) ?? {};
      const until = (cool[who.id] ?? 0) + UNDO_COOLDOWN_MS;
      if (cool[who.id] !== undefined && until > now)
        return fail("cooldown", `you can propose again in ${Math.ceil((until - now) / 60_000)} min`);
      const logcount = (await this.d.store.get<number>("logcount")) ?? 0;
      if (logcount === 0) return fail("nothing", "the game has no move to take back");
      const n = Math.min(count, logcount);
      await this.d.store.put("undocool", { ...cool, [who.id]: now });
      await this.d.store.put("undo", { seat, name: who.name, count: n, accepted: [], logcount });
      await this.broadcastUndo(meta);
      return { ok: true };
    });
  }

  /** The seats that are asked about a proposal of `proposer`: the other human players (an AI is not asked). */
  private askedAbout(meta: Meta, proposer: number): number[] {
    return meta.seats.map((s, i) => (s && !s.bot && i !== proposer ? i : -1)).filter((i) => i >= 0);
  }

  /** An answer of a player who was asked about the proposal. */
  voteUndo(who: Identity, accept: boolean): Promise<SubmitResult> {
    return this.serial(async () => {
      const meta = await this.meta();
      const prop = await this.d.store.get<UndoProposal>("undo");
      if (meta === undefined || meta.status !== "playing" || prop === undefined) return fail("no_proposal", "there is nothing to answer");
      const seat = meta.seats.findIndex((s) => s?.id === who.id);
      if (seat < 0 || seat === prop.seat) return fail("not_asked", "you are not asked");
      if (!accept) {
        await this.d.store.delete("undo");
        await this.systemChat(
          `${who.name} denied taking back the last ${prop.count} move${prop.count === 1 ? "" : "s"} that ${prop.name} proposed.`,
          "Table",
        );
        await this.broadcastUndo(meta);
        return { ok: true };
      }
      const accepted = prop.accepted.includes(seat) ? prop.accepted : [...prop.accepted, seat];
      if (!this.askedAbout(meta, prop.seat).every((i) => accepted.includes(i))) {
        await this.d.store.put("undo", { ...prop, accepted });
        await this.broadcastUndo(meta);
        return { ok: true };
      }
      const done = await this.rewind(prop.count, UNDO_MAX, (r) => ({
        from: "Table",
        text: `The players agreed to take back the last ${r} move${r === 1 ? "" : "s"} (proposed by ${prop.name}).`,
      }));
      if (!done.ok) {
        await this.d.store.delete("undo");
        await this.broadcastUndo(meta);
        return done;
      }
      return { ok: true };
    });
  }

  /** The proposal that waits (if any) and when each player may propose again, to every connection. */
  private async broadcastUndo(meta: Meta): Promise<void> {
    for (const c of this.d.connections()) await this.sendUndo(c, meta);
  }

  private async sendUndo(conn: Connection, meta: Meta): Promise<void> {
    if (meta.status === "lobby") return;
    const prop = meta.status === "playing" ? await this.d.store.get<UndoProposal>("undo") : undefined;
    const cool = (await this.d.store.get<Record<string, number>>("undocool")) ?? {};
    const last = conn.who === null ? undefined : cool[conn.who];
    conn.send({
      t: "undo",
      proposal:
        prop === undefined
          ? null
          : { seat: prop.seat, name: prop.name, count: prop.count, accepted: prop.accepted, total: meta.seats.length },
      allowed: undoAllowed(meta),
      until: last === undefined ? null : last + UNDO_COOLDOWN_MS,
    });
  }

  /** A line of the chat from the administrator, for everybody at the table. */
  private async systemChat(text: string, from = "Administrator"): Promise<void> {
    const lines = (await this.d.store.get<ChatEntry[]>("chat")) ?? [];
    const entry: ChatEntry = { n: (lines.at(-1)?.n ?? 0) + 1, name: from, seat: null, text, at: this.d.now() };
    await this.d.store.put("chat", [...lines, entry].slice(-CHAT_KEEP));
    for (const c of this.d.connections()) c.send({ t: "chat", entries: [entry] });
  }

  /**
   * An administrator cancels a lobby or a game that is being played. A lobby is destroyed like an emptied one. A game that was started ends without a
   * result: nobody wins or loses, and nobody's rating changes, whether the game was rated or not (the ratings are only settled by `finish`).
   */
  adminCancel(): Promise<SubmitResult> {
    return this.serial(async () => {
      const meta = await this.meta();
      if (meta === undefined || (meta.status !== "lobby" && meta.status !== "playing")) return fail("not_open", "the game is not open");
      if (meta.status === "lobby") {
        meta.status = "cancelled";
        await this.broadcastLobby(meta);
        await this.d.sink.removeLobby(meta.id);
        await this.d.store.clear();
        this.logCache = null;
      } else {
        meta.status = "cancelled";
        meta.endedAt = this.d.now();
        await this.d.store.put("meta", meta);
        await this.d.sink.recordCancelled(meta);
        for (const c of this.d.connections()) c.send({ t: "cancelled" });
        this.archiveSoon(); // the game as far as it went is the last version of its file
      }
      await this.d.setAlarm(null);
      return { ok: true };
    });
  }

  private readonly lastChat = new Map<string, number>();
  private readonly previews = new Throttle(20, 2); // each preview is two calls to the engine

  /** Somebody who is signed in (a player, or a spectator) says something to the table: everybody connected gets the line, and the last CHAT_KEEP lines are kept. */
  chat(who: Identity, raw: string): Promise<SubmitResult> {
    return this.serial(async () => {
      const meta = await this.meta();
      if (meta === undefined || meta.status === "cancelled") return fail("unknown_game", "there is no chat at this table");
      // control characters and the line breaks are blanks: a line is one line of text, which the page shows as text only
      const text = Array.from(raw)
        .map((ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? " " : ch))
        .join("")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, CHAT_MAX_CHARS);
      if (text === "") return fail("empty", "write something first");
      const now = this.d.now();
      const last = this.lastChat.get(who.id);
      if (last !== undefined && now - last < CHAT_GAP_MS) return fail("too_fast", "wait a moment before the next line");
      this.lastChat.set(who.id, now);
      const lines = (await this.d.store.get<ChatEntry[]>("chat")) ?? [];
      const seat = meta.seats.findIndex((s) => s?.id === who.id);
      const entry: ChatEntry = {
        n: (lines.at(-1)?.n ?? 0) + 1,
        name: who.name,
        seat: seat >= 0 ? seat : null,
        ...(who.num === undefined ? {} : { num: who.num }),
        text,
        at: now,
      };
      const kept = [...lines, entry].slice(-CHAT_KEEP);
      await this.d.store.put("chat", kept);
      for (const c of this.d.connections()) c.send({ t: "chat", entries: [entry] });
      return { ok: true };
    });
  }

  /** A player of the lobby connects, or a connection of theirs closes: they were there until now. */
  touch(who: Identity): Promise<void> {
    return this.serial(async () => {
      const meta = await this.meta();
      if (meta?.status === "lobby" && meta.joined.includes(who.id)) await this.markSeen(who.id);
    });
  }

  private async start(meta: Meta): Promise<void> {
    meta.invites = undefined; // every seat is taken: what is left of the invitations is the refusals
    if (meta.seats.some((s) => s?.bot)) meta.rated = false; // a game with an AI is never rated
    // EXP-ORG-14: with organizations every player chooses the organization and the quick start cards at the same time (a game for one player has nobody to wait for)
    const simul = meta.options.players >= 2 ? { simul_setup: true } : {}; // the choices and the tucks of the setup are made at the same time (EXP-ORG-14)
    // EXP-ORG-15 (owner, 2026-10-31): with organizations the points are gained by a move of the player (Futurespan Institute needs the free action before them)
    const manual = meta.options.organizations === true ? { manual_vp: true } : {};
    meta.options = { ...meta.options, ...simul, ...manual, seed: meta.options.seed ?? this.d.newSeed() }; // the host may have chosen it (init)
    const res = await this.d.engine.newGame(meta.options);
    // Decision D28: the seats are drawn now, so neither the host nor the order of joining decides who sits where. (The engine draws the first player.)
    // The players are put in the order of their ids first: the draw of one seed then gives the same seating to the same players however they joined
    // (a game that is made again with the same seed keeps the order of play).
    meta.seats = shuffledSeats(
      [...meta.seats].sort((a, b) => ((a?.id ?? "") < (b?.id ?? "") ? -1 : (a?.id ?? "") > (b?.id ?? "") ? 1 : 0)),
      meta.options.seed ?? 0,
    );
    meta.status = "playing";
    meta.startedAt = this.d.now();
    await this.d.store.put("state", res.state);
    this.viewCache = null;
    await this.d.store.put("logcount", 0);
    await this.d.store.put("clock", clocks.initialClock(meta.clock, meta.seats.length));
    await this.d.store.put("meta", meta);
    await this.d.sink.recordStart(meta);
    await this.runClock(meta, res.state);
    await this.broadcastViews();
    this.archiveSoon();
    this.botSoon();
  }

  // --- play ----------------------------------------------------------------------------------------------------------------

  /**
   * What a move would change for the player who is to act (points and resources, as the net change that the log shows), without making it, so that
   * the page can show the result before the player confirms. Nothing is stored. Only the player to act may ask, and only the change of that player's
   * own numbers is returned.
   */
  async preview(who: Identity, action: Action): Promise<Record<string, number> | null> {
    const meta = await this.meta();
    if (meta === undefined || meta.status !== "playing") return null;
    const seat = meta.seats.findIndex((s) => s?.id === who.id);
    if (seat < 0) return null;
    const state = await this.state();
    if (!actors(state).includes(seat)) return null;
    if (!this.previews.take(who.id, this.d.now())) return null;
    try {
      // a move that shows something hidden (the next exploration card, a card of the deck ...) is not previewed: its result would give the hidden card away
      const view = await this.d.engine.project(state, seat);
      // (a move that is not found among the legal ones is not previewed either: nothing would say whether it shows something hidden)
      const wanted = moveText(action);
      const at = view.legal.findIndex((m) => moveText(m) === wanted);
      const move = view.legal[at];
      if (move === undefined || (view.notes?.[at] as { irreversible?: boolean } | null | undefined)?.irreversible) return null;
      const res = await this.d.engine.apply(state, move as Action);
      const delta = res.events.find((e) => e.type === "delta" && e.player === seat) as { changes?: Record<string, number> } | undefined;
      return delta?.changes ?? {};
    } catch {
      return null; // an illegal move, or the engine is not reachable: no preview
    }
  }

  /** `seq` is the number of actions the client has seen; it makes a repeated or late message harmless. */
  submit(who: Identity, seq: number, action: Action): Promise<SubmitResult> {
    return this.serial(() => this.doSubmit(who, seq, action));
  }

  private async doSubmit(who: Identity, seq: number, action: Action): Promise<SubmitResult> {
    const meta = await this.meta();
    if (meta === undefined || meta.status !== "playing") return fail("not_playing", "the game is not being played");
    const seat = meta.seats.findIndex((s) => s?.id === who.id);
    if (seat < 0) return fail("not_seated", "you are not a player of this game");
    const state = await this.state();
    const count = (await this.d.store.get<number>("logcount")) ?? 0;
    // a move of the simultaneous setup (it names its seat, EXP-ORG-14) is made while the others move too, so the count the client saw is not asked for
    if (seq !== count && action.seat === undefined) return fail("stale", `the game is at action ${count}, not ${seq}`);
    // in the simultaneous setup a player who has locked in is not asked, but may unlock (the engine decides whether it is legal now)
    const unlocking = action.type === "setup_unlock" && state.pending[0]?.kind === "setup_choice";
    if (!actors(state).includes(seat) && !unlocking) return fail("not_your_turn", "it is not your turn");
    // EXP-ORG-14: a move of the simultaneous setup names its seat; nobody may move for another seat
    if (action.seat !== undefined && action.seat !== seat) return fail("not_your_turn", "that move is for another player");
    return this.play(meta, seat, count, state, action);
  }

  /** The move of the seat that is to act, checked: the engine applies it, the log and the views follow. */
  private async play(meta: Meta, seat: number, count: number, state: GameState, action: Action): Promise<SubmitResult> {
    let res: Awaited<ReturnType<Engine["apply"]>>;
    // the views that the connected players are sent next come with the move (one round trip, the state is sent once): see viewFor
    const viewers = [...new Set(this.d.connections().map((c) => this.connSeat(meta, c)))];
    let views: View[] | undefined;
    const t0 = Date.now();
    try {
      if (this.d.engine.applyWithViews && viewers.length > 0) {
        const out = await this.d.engine.applyWithViews(state, action, viewers);
        res = out.result;
        views = out.views;
      } else res = await this.d.engine.apply(state, action);
    } catch (e) {
      if (e instanceof IllegalAction) return { ok: false, code: "illegal", message: e.message, legal: e.legal };
      throw e;
    }
    const engineMs = Date.now() - t0;
    const now = this.d.now();
    const entry: LogEntry = { seq: count, seat, action, at: now, events: res.events };
    await this.d.store.put(logKey(count), entry);
    if (this.logCache !== null) {
      if (this.logCache.length === count) this.logCache = [...this.logCache, entry];
      else this.logCache = null; // not the log that this move continues: read it again when it is needed
    }
    await this.d.store.put("logcount", count + 1);
    await this.d.store.put("state", res.state);
    const cached = new Map<number, Promise<View>>();
    if (views) viewers.forEach((v, i) => cached.set(v ?? -1, Promise.resolve(views[i] as View)));
    this.viewCache = { count: count + 1, views: cached };
    if ((await this.d.store.get<UndoProposal>("undo")) !== undefined) {
      await this.d.store.delete("undo"); // a move was made: the proposal was about the game before it
      await this.broadcastUndo(meta);
    }
    for (const c of this.d.connections()) c.send({ t: "log", from: count, entries: [publicEntry(entry, this.connSeat(meta, c))] });
    // A move of the simultaneous setup that leaves the player choosing (EXP-ORG-14: choosing again) does not stop their clock: only the lock does,
    // so that nobody gains time by choosing again and again.
    const keepsChoosing = action.seat !== undefined && actors(res.state).includes(seat);
    if (!keepsChoosing) {
      const base = await this.clockOf(meta);
      const locking = state.pending[0]?.kind === "setup_choice"; // the setup: a lock pauses the clock, with no increment
      await this.d.store.put("clock", locking ? clocks.pause(meta.clock, base, now, seat) : clocks.stop(meta.clock, base, now, seat));
    }
    if (res.state.phase === "finished") {
      await this.finish(meta, res.state, "completed");
      return { ok: true };
    }
    await this.runClock(meta, res.state);
    const t1 = Date.now();
    await this.broadcastViews();
    // where the time of a move goes (the engine round trip, the storage writes, the views): read it in the logs of the Worker
    console.info(
      JSON.stringify({
        move: "timing",
        game: meta.id,
        seq: count,
        engineMs,
        storeMs: t1 - t0 - engineMs,
        viewsMs: Date.now() - t1,
        viewers: viewers.length,
      }),
    );
    this.archiveSoon();
    this.botSoon();
    return { ok: true };
  }

  // --- the AI seats ----------------------------------------------------------------------------------------------------------

  private botWork: Promise<void> = Promise.resolve();
  private botBusy = false;
  private botFailures = 0;

  /** The time of the next request to the AI: BOT_RETRY_MS after the first failure, twice as long after each next one, and BOT_RETRY_MAX_MS after the BOT_RETRY_TRIES-th. */
  private botRetryAt(): number {
    const wait = this.botFailures > BOT_RETRY_TRIES ? BOT_RETRY_MAX_MS : BOT_RETRY_MS * 2 ** Math.max(0, this.botFailures - 1);
    return this.d.now() + wait;
  }

  /** Resolves when the AI has nothing more to do right now (tests wait for it). */
  botIdle(): Promise<void> {
    return this.botWork;
  }

  /** If an AI seat is to act, ask the service for its move in the background, once at a time; a failure is retried by the alarm. */
  private botSoon(): void {
    if (!this.d.bot || this.botBusy) return;
    this.botBusy = true;
    this.botWork = this.runBot()
      .catch(() => {
        this.botFailures += 1;
        return this.serial(() => this.d.setAlarm(this.botRetryAt()));
      })
      .finally(() => {
        this.botBusy = false;
      });
    this.d.defer?.(this.botWork);
  }

  private async runBot(): Promise<void> {
    const bot = this.d.bot;
    if (!bot) return;
    for (;;) {
      const step = await this.serial(async () => {
        const meta = await this.meta();
        if (meta === undefined || meta.status !== "playing") return null;
        const state = await this.state();
        const seat = actors(state).find((s) => meta.seats[s]?.bot);
        const who = seat === undefined ? undefined : meta.seats[seat];
        if (seat === undefined || !who?.bot) return null;
        const log = await this.readLog();
        const kept = await this.d.store.get<{ count: number; seat: number; plan: Action[] }>("botplan");
        const plan = kept !== undefined && kept.count === log.length && kept.seat === seat ? kept.plan : [];
        return {
          seat,
          count: log.length,
          req: { model: who.bot.model, options: meta.options, actions: log.map((e) => e.action), seat, plan },
        };
      });
      if (step === null) return;
      const reply = await bot.move(step.req);
      const again = await this.serial(async () => {
        const meta = await this.meta();
        if (meta === undefined || meta.status !== "playing") return false;
        const state = await this.state();
        const count = (await this.d.store.get<number>("logcount")) ?? 0;
        if (count !== step.count || !actors(state).includes(step.seat)) return true; // the game moved on while the service thought: ask again
        const res = await this.play(meta, step.seat, count, state, reply.action);
        if (!res.ok) throw new Error(`the AI played an illegal move: ${res.message}`);
        await this.d.store.put("botplan", { count: count + 1, seat: step.seat, plan: reply.plan });
        this.botFailures = 0;
        return true;
      });
      if (!again) return;
    }
  }

  resign(who: Identity): Promise<SubmitResult> {
    return this.serial(() => this.doResign(who));
  }

  private async doResign(who: Identity): Promise<SubmitResult> {
    const meta = await this.meta();
    if (meta === undefined || meta.status !== "playing") return fail("not_playing", "the game is not being played");
    const seat = meta.seats.findIndex((s) => s?.id === who.id);
    if (seat < 0) return fail("not_seated", "you are not a player of this game");
    await this.finish(meta, await this.state(), "resigned", seat);
    return { ok: true };
  }

  /** Called when the alarm rings: in a game of 1 or 2 players the player whose time is up forfeits (docs/PLAN.md section 6). */
  onAlarm(): Promise<void> {
    return this.serial(() => this.doAlarm());
  }

  private async doAlarm(): Promise<void> {
    const meta = await this.meta();
    if (meta === undefined) return;
    if (meta.status === "finished" || meta.status === "cancelled") {
      this.archiveSoon(); // an archive write failed earlier: try again
      return;
    }
    if (meta.status === "lobby") {
      // Players not seen for LOBBY_GRACE_MS who have no open connection have left; a lobby that empties this way is destroyed. A page that the
      // browser has put to sleep cannot ping but keeps its connection: the player stays for as long as it is open (D27a).
      const seen = (await this.d.store.get<Record<string, number>>("seen")) ?? {};
      const now = this.d.now();
      for (const id of [...meta.joined]) {
        if (now - (seen[id] ?? 0) <= LOBBY_GRACE_MS) continue;
        if (this.stillConnected(meta, id)) await this.markSeen(id);
        else if (await this.removeFromLobby(meta, id)) return;
      }
      const left = (await this.d.store.get<Record<string, number>>("seen")) ?? {};
      const oldest = Math.min(...meta.joined.map((id) => left[id] ?? now));
      await this.d.setAlarm(oldest + LOBBY_GRACE_MS + 1);
      return;
    }
    if (meta.status !== "playing") return;
    this.botSoon(); // a request to the AI that failed is made again
    if (meta.seats.length >= KICK_FROM_PLAYERS) return;
    const clock = await this.d.store.get<clocks.ClockState | { running: number | null; since: number; bank: number[] }>("clock");
    if (clock === undefined) return;
    const seat = clocks.expired(meta.clock, clocks.normalize(clock), this.d.now());
    // an AI seat has no clock that can run out; its request is retried
    if (seat !== null && meta.seats[seat]?.bot) await this.d.setAlarm(this.botRetryAt());
    else if (seat !== null) await this.finish(meta, await this.state(), "timeout", seat);
    else await this.d.setAlarm(clocks.deadline(meta.clock, clocks.normalize(clock)));
  }

  /** Decision D24: in a game of 3 or 4 players any other player can kick a player whose clock is in the negative. The game ends and the others all share first place. */
  kick(who: Identity, target: number): Promise<SubmitResult> {
    return this.serial(async () => {
      const meta = await this.meta();
      if (meta === undefined || meta.status !== "playing") return fail("not_playing", "the game is not being played");
      const seat = meta.seats.findIndex((s) => s?.id === who.id);
      if (seat < 0) return fail("not_seated", "you are not a player of this game");
      if (meta.seats.length < KICK_FROM_PLAYERS) return fail("no_kick", "players can only be kicked in games of 3 or 4 players");
      if (!Number.isInteger(target) || target < 0 || target >= meta.seats.length || target === seat) {
        return fail("bad_target", "choose another player");
      }
      const stored = await this.d.store.get<clocks.ClockState>("clock");
      const clock = stored === undefined ? undefined : clocks.normalize(stored);
      if (clock === undefined || !clocks.overdue(meta.clock, clock, this.d.now(), target)) {
        return fail("not_overdue", "that player's clock is not in the negative");
      }
      await this.finish(meta, await this.state(), "kicked", target);
      return { ok: true };
    });
  }

  /** The clock as stored (a game started before the clock could run for several players has the older form). */
  private async clockOf(meta: Meta): Promise<clocks.ClockState> {
    const stored = await this.d.store.get<clocks.ClockState>("clock");
    return stored === undefined ? clocks.initialClock(meta.clock, meta.seats.length) : clocks.normalize(stored);
  }

  private async runClock(meta: Meta, state: GameState): Promise<void> {
    const who = actors(state);
    let base = await this.clockOf(meta);
    if (state.pending[0]?.kind !== "setup_choice") base = clocks.clearPaused(base);
    const clock = who.length === 0 ? base : clocks.start(base, who, this.d.now());
    await this.d.store.put("clock", clock);
    // Only a game of 1 or 2 players ends at once when a clock runs out; in the others the players decide (kick).
    await this.d.setAlarm(meta.seats.length < KICK_FROM_PLAYERS ? clocks.deadline(meta.clock, clock) : null);
  }

  private async finish(meta: Meta, state: GameState, reason: EndReason, forfeit?: number): Promise<void> {
    const players = meta.seats.length;
    const scores = Array.from({ length: players }, (_, i) => state.players[i]?.score ?? 0);
    const totals = state.final_scores.length > 0 ? Array.from({ length: players }, (_, i) => finalTotal(state, i, scores[i] ?? 0)) : scores;
    const ranking = reason === "kicked" ? rankKicked(totals, forfeit ?? 0) : rank(totals, forfeit);
    const winners = reason === "completed" ? winnersOf(state, players, ranking) : ranking.filter((r) => r.rank === 1).map((r) => r.seat);
    const result: Result = { reason, ranking, winners, finalScores: state.final_scores, ...(forfeit === undefined ? {} : { forfeit }) };
    meta.status = "finished";
    meta.endedAt = this.d.now();
    meta.result = result;
    await this.d.store.put("meta", meta);
    await this.d.setAlarm(null);
    const log = await this.readLog();
    // A rated game with registered players always counts, however it ends and however short it was (decision D24).
    const counts = meta.rated && meta.seats.every((s) => s?.registered === true && !s.bot) && players >= 2;
    await this.d.store.put("counted", counts);
    await this.d.sink.recordEnd({ meta, result, actions: log.length, rated: counts }, log);
    // Before the players are told: these must not depend on whether the views can be made and sent.
    this.archiveSoon();
    if (reason === "completed") this.recordStatsSoon(meta, result, log);
    await this.broadcastViews();
    for (const c of this.d.connections()) c.send({ t: "ended", result });
  }

  /** The statistics of a game that was played to its end are made by the engine and stored in the background; a failure only leaves the game out of them. */
  private recordStatsSoon(meta: Meta, result: Result, log: LogEntry[]): void {
    const { engine, sink } = this.d;
    if (!engine.stats || !sink.recordStats) return;
    const work = engine
      .stats(
        meta.options,
        log.map((e) => e.action),
        meta.rng === "exact" ? "exact" : "double",
      )
      .then((stats) => sink.recordStats?.(meta, result, stats))
      .catch(() => undefined);
    this.d.defer?.(work);
  }

  // --- the archive (decision D25) --------------------------------------------------------------------------------------------

  /** Write what is not yet in the archive, in the background. A failure is retried at the next action, and every minute once the game is over. */
  private archiveSoon(): void {
    const run = this.archiveQueue.then(() => this.flushArchive()).catch(() => undefined);
    this.archiveQueue = run;
    this.d.defer?.(run);
  }

  /** Resolves when the archive writes started so far are over (the tests wait for it). */
  archived(): Promise<unknown> {
    return this.archiveQueue;
  }

  private async flushArchive(): Promise<void> {
    const meta = await this.meta();
    if (meta === undefined || meta.startedAt === undefined) return; // a lobby that never started has nothing to replay
    const ended = meta.status === "finished" || meta.status === "cancelled";
    if (!ended && meta.status !== "playing") return;
    const progress = (await this.d.store.get<ArchiveProgress>("archive")) ?? { actions: 0, done: false };
    if (progress.done) return;
    const count = (await this.d.store.get<number>("logcount")) ?? 0;
    // a game in progress is written at the start and then every ARCHIVE_EVERY actions; the end of the game is always written
    if (!ended && progress.header && count - progress.actions < ARCHIVE_EVERY) return;
    try {
      if (progress.table === undefined) {
        const table = await this.d.sink.gameNum?.(meta.id);
        if (table) progress.table = table;
      }
      const log = await this.readLog();
      const replay = replayOf(meta, log, (await this.d.store.get<boolean>("counted")) ?? false, progress.table);
      await this.d.archive.put(gamePath(meta, progress.table), replay);
      progress.header = true;
      progress.actions = count;
      progress.done = ended;
      progress.failures = undefined;
      await this.d.store.put("archive", progress);
    } catch (e) {
      console.error(`archive of game ${meta.id} failed, will retry:`, e);
      if (ended) {
        progress.failures = (progress.failures ?? 0) + 1;
        await this.d.store.put("archive", progress);
        const wait = Math.min(ARCHIVE_RETRY_MAX_MS, ARCHIVE_RETRY_MS * 2 ** Math.min(progress.failures - 1, 20));
        await this.d.setAlarm(this.d.now() + wait);
      }
    }
  }

  /** The whole game as a replay file, for a finished game only (a game in progress would give away the seed). Without `undo` and the moves it took back. */
  async replayFile(): Promise<ReplayFile | null> {
    const meta = await this.meta();
    if (meta === undefined || meta.status !== "finished") return null;
    const progress = await this.d.store.get<ArchiveProgress>("archive");
    return replayOf(meta, await this.readLog(), (await this.d.store.get<boolean>("counted")) ?? false, progress?.table);
  }

  // --- connections ---------------------------------------------------------------------------------------------------------

  /** Send a new connection what it needs to see now. */
  connect(conn: Connection): Promise<void> {
    // one at a time with the moves, so that the log sent is the one the moves that follow continue
    return this.serial(() => this.doConnect(conn));
  }

  private async doConnect(conn: Connection): Promise<void> {
    const meta = await this.meta();
    if (meta === undefined) {
      conn.send({ t: "error", code: "unknown_game", message: "no such game" });
      return;
    }
    conn.send({ t: "chat", entries: (await this.d.store.get<ChatEntry[]>("chat")) ?? [], replace: true }); // the chat is the same on every device and after a refresh
    if (meta.status === "lobby") conn.send(lobbyMessage(meta, conn.who));
    else {
      await this.sendView(conn, meta);
      await this.sendLog(conn, meta);
      await this.sendUndo(conn, meta);
    }
  }

  /** The whole log, from its start (the client replaces what it had): on connecting, and when an administrator took actions back. */
  private async sendLog(conn: Connection, meta: Meta): Promise<void> {
    // the log goes in pieces of LOG_CHUNK moves: a long game (a solo rival can play several turns in one move) would make one very large message
    const seat = this.connSeat(meta, conn);
    const log = (await this.readLog()).map((e) => publicEntry(e, seat));
    for (let from = 0; from === 0 || from < log.length; from += LOG_CHUNK)
      conn.send({ t: "log", from, entries: log.slice(from, from + LOG_CHUNK) });
  }

  /** The seat of a connection (null for a spectator). */
  private connSeat(meta: Meta, conn: Connection): number | null {
    const seat = conn.who === null ? -1 : meta.seats.findIndex((s) => s?.id === conn.who);
    return seat >= 0 ? seat : null;
  }

  /** What the clients are told: the view of each seat, or the spectator view. */
  private async broadcastViews(): Promise<void> {
    const meta = await this.meta();
    if (meta === undefined) return;
    await Promise.all(this.d.connections().map((c) => this.sendView(c, meta)));
  }

  private async sendView(conn: Connection, meta: Meta): Promise<void> {
    const seat = conn.who === null ? -1 : meta.seats.findIndex((s) => s?.id === conn.who);
    const view = await this.viewFor(seat >= 0 ? seat : null);
    const stored = await this.d.store.get<clocks.ClockState>("clock");
    const remaining = stored === undefined ? null : clocks.remaining(meta.clock, clocks.normalize(stored), this.d.now(), meta.seats.length);
    conn.send({
      t: "view",
      seq: (await this.d.store.get<number>("logcount")) ?? 0,
      status: meta.status,
      view: withoutSeed(view),
      names: meta.seats.map((s) => s?.name ?? ""),
      nums: meta.seats.map((s) => s?.num ?? null),
      remaining,
    });
  }

  // The view of a seat is worked out once for each state: the engine sent the views of the connected players with the move (see play), and a
  // second device of the same player, or a connection that comes later, shares the answer. Whatever replaces the state forgets them.
  private viewCache: { count: number; views: Map<number, Promise<View>> } | null = null;

  private async viewFor(seat: number | null): Promise<View> {
    const count = (await this.d.store.get<number>("logcount")) ?? 0;
    if (this.viewCache === null || this.viewCache.count !== count) this.viewCache = { count, views: new Map() };
    const cache = this.viewCache;
    const key = seat ?? -1;
    let view = cache.views.get(key);
    if (view === undefined) {
      view = this.state().then((state) => this.d.engine.project(state, seat));
      cache.views.set(key, view);
      view.catch(() => cache.views.delete(key)); // a failure is not remembered
    }
    return view;
  }

  /** Whether a silent player of a lobby has an open connection. Each one is sent the lobby again: a connection that is dead without the room knowing fails then. */
  private stillConnected(meta: Meta, id: string): boolean {
    let open = false;
    for (const c of this.d.connections()) {
      if (c.who !== id) continue;
      try {
        c.send(lobbyMessage(meta, id));
        open = true;
      } catch {
        // it is closed already
      }
    }
    return open;
  }

  private async broadcastLobby(meta: Meta): Promise<void> {
    for (const c of this.d.connections()) c.send(lobbyMessage(meta, c.who));
  }

  async log(): Promise<LogEntry[]> {
    return this.readLog();
  }

  // The log is one stored row for each action, and a game has hundreds. Reading all of them (a list) on every move of an AI seat, every connection and
  // every flush of the archive was most of the rows that the Durable Object read (the plan allows 5 million a day). The log is read from storage once
  // in the life of this object and kept in memory; a move adds its entry, taking actions back cuts it, and a game that is cleared forgets it.
  private logCache: LogEntry[] | null = null;

  /** The log of the game, oldest first. Do not change the array that comes back. */
  private async readLog(): Promise<LogEntry[]> {
    if (this.logCache === null) this.logCache = await this.d.store.list<LogEntry>("log:");
    return this.logCache;
  }

  async meta(): Promise<Meta | undefined> {
    return this.d.store.get<Meta>("meta");
  }

  /** The game as anybody may see it: the seed is kept back until the game is over, because it gives the hidden information away (CLAUDE.md rule 6). */
  async publicMeta(): Promise<(Meta & { progress?: Progress }) | undefined> {
    const meta = await this.meta();
    if (meta === undefined || meta.status === "finished") return meta;
    const { seed: _seed, ...options } = meta.options;
    const progress = meta.status === "playing" ? await this.progress(meta) : undefined;
    return { ...meta, options: options as Meta["options"], ...(progress ? { progress } : {}) };
  }

  /** Where a game in progress stands, for the page that lists the games to watch: the round and the turn, and the points that everybody can see. */
  private async progress(meta: Meta): Promise<Progress | undefined> {
    const s = await this.d.store.get<GameState>("state");
    if (s === undefined) return undefined;
    const rival = s.rival ? s.players[s.rival.index]?.score : undefined;
    return {
      round: s.round,
      turn: s.turn,
      scores: meta.seats.map((_, i) => s.players[i]?.score ?? 0),
      ...(rival === undefined ? {} : { rival }),
      actions: (await this.d.store.get<number>("logcount")) ?? 0,
    };
  }

  /** The seat of an identity in this game, or null. */
  async seatOf(who: Identity): Promise<number | null> {
    const meta = await this.meta();
    const i = meta?.seats.findIndex((s) => s?.id === who.id) ?? -1;
    return i >= 0 ? i : null;
  }

  private async state(): Promise<GameState> {
    const s = await this.d.store.get<GameState>("state");
    if (s === undefined) throw new Error("the game has no state");
    return s;
  }
}

/** A take back is proposed in a game of two or more players who are all human (not a solo game, not a game with an AI). */
function undoAllowed(meta: Meta): boolean {
  return meta.seats.length >= 2 && meta.seats.every((s) => s && !s.bot);
}

function fail(code: string, message: string): { ok: false; code: string; message: string } {
  return { ok: false, code, message };
}

/** What a connection sees of the lobby: the seats, the settings of the game, who the host is and which seat is the connection's own. */
function lobbyMessage(meta: Meta, who: string | null = null): ServerMessage {
  const { seed: _seed, ...options } = meta.options;
  const you = who === null ? -1 : meta.seats.findIndex((s) => s?.id === who);
  return {
    t: "lobby",
    status: meta.status,
    hostSeat: meta.seats.findIndex((s) => s?.id === meta.host),
    you: you >= 0 ? you : null,
    full: meta.seats.every((s) => s !== null),
    options: options as Meta["options"],
    seeded: meta.seedChosen === true,
    seats: meta.seats.map((s) =>
      s === null ? null : s.bot ? { name: s.name, bot: true as const } : { name: s.name, ...(s.num === undefined ? {} : { num: s.num }) },
    ),
    invites: meta.seats.map((_, seat) => {
      const i = (meta.invites ?? []).find((x) => x.seat === seat);
      return i === undefined ? null : { name: i.name, ...(i.num === undefined ? {} : { num: i.num }), status: i.status };
    }),
    host: meta.seats.find((s) => s?.id === meta.host)?.name ?? null,
    rated: meta.rated,
    clock: meta.clock,
  };
}

function finalTotal(state: GameState, seat: number, fallback: number): number {
  const row = state.final_scores.find((r) => (r as { player?: number }).player === seat) as { total?: number } | undefined;
  return row?.total ?? fallback;
}

/** Rank seats by score, best first; equal scores share a rank; a forfeiting seat is last (docs/PLAN.md section 6). */
export function rank(totals: number[], forfeit?: number): RankedSeat[] {
  const contenders = totals.map((score, seat) => ({ seat, score })).filter((x) => x.seat !== forfeit);
  contenders.sort((a, b) => b.score - a.score);
  const out: RankedSeat[] = [];
  contenders.forEach((c, i) => {
    const prev = out[i - 1];
    out.push({ seat: c.seat, score: c.score, rank: prev !== undefined && prev.score === c.score ? prev.rank : i + 1 });
  });
  if (forfeit !== undefined) out.push({ seat: forfeit, score: totals[forfeit] ?? 0, rank: contenders.length + 1 });
  return out.sort((a, b) => a.seat - b.seat);
}

/** A player was kicked: the others all share first place and the kicked player is behind them. */
export function rankKicked(totals: number[], kicked: number): RankedSeat[] {
  return totals.map((score, seat) => ({ seat, score, rank: seat === kicked ? 2 : 1 }));
}

/** The engine names the winners among its players; in the solo game the rival is not a seat, so the human wins or loses. */
function winnersOf(state: GameState, players: number, ranking: RankedSeat[]): number[] {
  if (state.rival !== null && state.rival !== undefined) return state.winners.filter((w) => w < players);
  return ranking.filter((r) => r.rank === 1).map((r) => r.seat);
}
