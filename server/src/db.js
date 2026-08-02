import pg from "pg";

const { Pool } = pg;

const hasDatabase = Boolean(process.env.DATABASE_URL);

export const pool = hasDatabase
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.PGSSLMODE === "disable" ? false : { rejectUnauthorized: false },
    })
  : null;

export async function initDb() {
  if (!pool) {
    console.log("Wordfront persistence: DATABASE_URL not set. Running without Postgres persistence.");
    return;
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS matches (
      id TEXT PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ended_at TIMESTAMPTZ,
      status TEXT,
      winner_name TEXT,
      winner_id TEXT,
      player_count INTEGER,
      move_count INTEGER,
      duration_seconds INTEGER,
      final_state JSONB
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS player_stats (
      player_key TEXT PRIMARY KEY,
      display_name TEXT,
      games_played INTEGER NOT NULL DEFAULT 0,
      wins INTEGER NOT NULL DEFAULT 0,
      total_score INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);


  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_users (
      discord_user_id TEXT PRIMARY KEY,
      discord_username TEXT,
      discord_global_name TEXT,
      first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      launch_count INTEGER NOT NULL DEFAULT 1
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_sessions (
      session_id TEXT PRIMARY KEY,
      discord_user_id TEXT NOT NULL
        REFERENCES app_users(discord_user_id)
        ON DELETE CASCADE,
      started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ended_at TIMESTAMPTZ,
      platform TEXT,
      guild_id TEXT,
      channel_id TEXT
    );
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_app_users_last_seen
    ON app_users(last_seen_at DESC);
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_app_sessions_user_started
    ON app_sessions(discord_user_id, started_at DESC);
  `);

  console.log("Wordfront persistence: Postgres connected.");
}

export async function saveMatch(game) {
  if (!pool || !game?.id) return;

  const winner = game.winner || null;
  const players = game.players || [];

  await pool.query(
    `
    INSERT INTO matches (
      id, ended_at, status, winner_name, winner_id, player_count,
      move_count, duration_seconds, final_state
    )
    VALUES ($1, NOW(), $2, $3, $4, $5, $6, $7, $8::jsonb)
    ON CONFLICT (id) DO UPDATE SET
      ended_at = EXCLUDED.ended_at,
      status = EXCLUDED.status,
      winner_name = EXCLUDED.winner_name,
      winner_id = EXCLUDED.winner_id,
      player_count = EXCLUDED.player_count,
      move_count = EXCLUDED.move_count,
      duration_seconds = EXCLUDED.duration_seconds,
      final_state = EXCLUDED.final_state
    `,
    [
      game.id,
      game.status || "unknown",
      winner?.name || null,
      winner?.id || null,
      players.length,
      game.moveCount || 0,
      game.durationSeconds || 0,
      JSON.stringify(game),
    ]
  );

  for (const player of players) {
    const playerKey = player.id || player.name;
    const won = winner?.id && player.id === winner.id ? 1 : 0;
    const score = Number(player.score || 0);

    await pool.query(
      `
      INSERT INTO player_stats (
        player_key, display_name, games_played, wins, total_score, updated_at
      )
      VALUES ($1, $2, 1, $3, $4, NOW())
      ON CONFLICT (player_key) DO UPDATE SET
        display_name = EXCLUDED.display_name,
        games_played = player_stats.games_played + 1,
        wins = player_stats.wins + EXCLUDED.wins,
        total_score = player_stats.total_score + EXCLUDED.total_score,
        updated_at = NOW()
      `,
      [playerKey, player.name || "Player", won, score]
    );
  }
}

export async function getLeaderboard(limit = 10) {
  if (!pool) return [];

  const result = await pool.query(
    `
    SELECT
      player_key,
      display_name,
      games_played,
      wins,
      total_score,
      CASE
        WHEN games_played = 0 THEN 0
        ELSE ROUND((wins::numeric / games_played::numeric) * 100, 1)
      END AS win_rate
    FROM player_stats
    ORDER BY wins DESC, total_score DESC, games_played DESC
    LIMIT $1
    `,
    [limit]
  );

  return result.rows;
}

export async function getRecentMatches(limit = 10) {
  if (!pool) return [];

  const result = await pool.query(
    `
    SELECT id, created_at, ended_at, status, winner_name, player_count, move_count, duration_seconds
    FROM matches
    ORDER BY ended_at DESC NULLS LAST, created_at DESC
    LIMIT $1
    `,
    [limit]
  );

  return result.rows;
}


export async function recordAppLaunch({
  sessionId,
  discordUserId,
  discordUsername = null,
  discordGlobalName = null,
  platform = null,
  guildId = null,
  channelId = null,
}) {
  if (!pool) {
    return {
      tracked: false,
      sessionId: null,
      returningUser: false,
      launchCount: 0,
    };
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const userResult = await client.query(
      `
      INSERT INTO app_users (
        discord_user_id,
        discord_username,
        discord_global_name,
        first_seen_at,
        last_seen_at,
        launch_count
      )
      VALUES ($1, $2, $3, NOW(), NOW(), 1)
      ON CONFLICT (discord_user_id) DO UPDATE SET
        discord_username = COALESCE(EXCLUDED.discord_username, app_users.discord_username),
        discord_global_name = COALESCE(EXCLUDED.discord_global_name, app_users.discord_global_name),
        last_seen_at = NOW(),
        launch_count = app_users.launch_count + 1
      RETURNING launch_count
      `,
      [discordUserId, discordUsername, discordGlobalName]
    );

    await client.query(
      `
      INSERT INTO app_sessions (
        session_id,
        discord_user_id,
        platform,
        guild_id,
        channel_id
      )
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (session_id) DO NOTHING
      `,
      [sessionId, discordUserId, platform, guildId, channelId]
    );

    await client.query("COMMIT");

    const launchCount = Number(userResult.rows[0]?.launch_count || 1);

    return {
      tracked: true,
      sessionId,
      returningUser: launchCount > 1,
      launchCount,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function endAppSession(sessionId) {
  if (!pool || !sessionId) return false;

  const result = await pool.query(
    `
    UPDATE app_sessions
    SET ended_at = COALESCE(ended_at, NOW())
    WHERE session_id = $1
    `,
    [sessionId]
  );

  return result.rowCount > 0;
}

export async function getAppAnalyticsStats() {
  if (!pool) {
    return {
      database_connected: false,
      unique_users: 0,
      total_launches: 0,
      returning_users: 0,
      users_last_24_hours: 0,
      users_last_7_days: 0,
      active_sessions: 0,
      total_sessions: 0,
    };
  }

  const result = await pool.query(`
    SELECT
      TRUE AS database_connected,
      (SELECT COUNT(*)::INTEGER FROM app_users) AS unique_users,
      (SELECT COALESCE(SUM(launch_count), 0)::INTEGER FROM app_users) AS total_launches,
      (
        SELECT COUNT(*)::INTEGER
        FROM app_users
        WHERE launch_count > 1
      ) AS returning_users,
      (
        SELECT COUNT(*)::INTEGER
        FROM app_users
        WHERE last_seen_at >= NOW() - INTERVAL '24 hours'
      ) AS users_last_24_hours,
      (
        SELECT COUNT(*)::INTEGER
        FROM app_users
        WHERE last_seen_at >= NOW() - INTERVAL '7 days'
      ) AS users_last_7_days,
      (
        SELECT COUNT(*)::INTEGER
        FROM app_sessions
        WHERE ended_at IS NULL
          AND started_at >= NOW() - INTERVAL '12 hours'
      ) AS active_sessions,
      (SELECT COUNT(*)::INTEGER FROM app_sessions) AS total_sessions
  `);

  return result.rows[0];
}

export async function getRecentAppUsers(limit = 25) {
  if (!pool) return [];

  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const result = await pool.query(
    `
    SELECT
      discord_user_id,
      discord_username,
      discord_global_name,
      first_seen_at,
      last_seen_at,
      launch_count
    FROM app_users
    ORDER BY last_seen_at DESC
    LIMIT $1
    `,
    [safeLimit]
  );

  return result.rows;
}
