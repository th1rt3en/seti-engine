// When a session ends (logout, a new password), the game pages that it left open must not go on playing: the Worker closes their connections.
import type { User } from "./auth";
import type { Db } from "./db";
import { disconnectGame } from "./worker";

/** Closes the connections of the player to their open tables. Best effort: a Worker that does not answer never stops a logout. Call it after the sessions ended. */
export async function dropConnections(
  db: Db,
  user: User,
  disconnect: (user: User, id: string) => Promise<unknown> = disconnectGame,
): Promise<void> {
  try {
    const games = await db.all<{ id: string }>(
      "SELECT g.id AS id FROM game_players p JOIN games g ON g.id = p.game_id WHERE p.user_id = ? AND g.status IN ('lobby', 'playing') LIMIT 20",
      user.id,
    );
    await Promise.race([Promise.allSettled(games.map((g) => disconnect(user, g.id))), new Promise((done) => setTimeout(done, 3000))]);
  } catch {
    // the session is over all the same
  }
}
