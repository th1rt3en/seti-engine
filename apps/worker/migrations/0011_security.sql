-- The games whose host chose the seed. Whoever knows the seed can know the cards, so a solo game in this table is not on the solo leaderboard.
-- (A table of its own and not a column: the development database runs every migration again at each start, and a column cannot be added twice.)
CREATE TABLE IF NOT EXISTS seeded_games (
  game_id TEXT PRIMARY KEY REFERENCES games(id)
);
-- The cookies of the administrator's page that were logged out before they expired (only a hash of each): a copy of one stops working too.
CREATE TABLE IF NOT EXISTS admin_revoked (
  token_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
