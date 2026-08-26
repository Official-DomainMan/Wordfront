import "dotenv/config";
import express from "express";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import { createServer } from "http";
import { Server } from "socket.io";
import {
  createGame,
  addPlayer,
  getPublicGame,
  playWord,
  botMove,
  surrenderGame,
} from "./gameEngine.js";
import {
  initDb,
  saveMatch,
  getLeaderboard,
  getRecentMatches,
  recordAppLaunch,
  endAppSession,
  getAppAnalyticsStats,
  getRecentAppUsers,
} from "./db.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 3001;
const app = express();
app.use(cors());
app.use(express.json());

const httpServer = createServer(app);
const io = new Server(httpServer, { cors: { origin: "*" } });

const games = new Map();
const socketToPlayer = new Map();
const persistedMatches = new Set();

function getBearerToken(req) {
  const authorization = String(req.headers.authorization || "");
  if (!authorization.toLowerCase().startsWith("bearer ")) return null;
  return authorization.slice(7).trim() || null;
}

async function fetchVerifiedDiscordUser(accessToken) {
  const response = await fetch("https://discord.com/api/v10/users/@me", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (!response.ok) {
    const details = await response.text();
    const error = new Error(
      `Discord user verification failed: ${response.status} ${details}`,
    );
    error.statusCode = 401;
    throw error;
  }

  return response.json();
}

function requireAnalyticsAdmin(req, res) {
  const configuredKey = process.env.ANALYTICS_ADMIN_KEY;
  const suppliedKey = String(req.headers["x-analytics-key"] || "");

  if (!configuredKey) {
    res.status(503).json({
      error: "ANALYTICS_ADMIN_KEY is not configured.",
    });
    return false;
  }

  if (!suppliedKey || suppliedKey !== configuredKey) {
    res.status(401).json({ error: "Unauthorized." });
    return false;
  }

  return true;
}

async function persistIfFinished(game) {
  if (!game?.id || persistedMatches.has(game.id)) return;
  if (game.status !== "finished" && !game.winner) return;

  try {
    await saveMatch(game);
    persistedMatches.add(game.id);
  } catch (error) {
    console.error("Failed to persist match:", error);
  }
}

app.post("/api/auth/exchange", async (req, res) => {
  try {
    const { code } = req.body || {};
    const clientId = process.env.DISCORD_CLIENT_ID;
    const clientSecret = process.env.DISCORD_CLIENT_SECRET;

    if (!code)
      return res.status(400).json({ error: "Missing authorization code." });
    if (!clientId || !clientSecret) {
      return res
        .status(500)
        .json({
          error:
            "Missing DISCORD_CLIENT_ID or DISCORD_CLIENT_SECRET on server.",
        });
    }

    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "authorization_code",
      code,
    });

    const tokenResponse = await fetch("https://discord.com/api/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });

    const data = await tokenResponse.json();
    if (!tokenResponse.ok) return res.status(tokenResponse.status).json(data);

    res.json({ access_token: data.access_token });
  } catch (error) {
    console.error("Discord auth exchange error:", error);
    res.status(500).json({ error: "Auth exchange failed." });
  }
});

app.post("/api/analytics/launch", async (req, res) => {
  console.log("[analytics] Launch endpoint reached", {
    hasAuthorization: Boolean(req.headers.authorization),
    sessionId: req.body?.sessionId ?? null,
  });
  try {
    const accessToken = getBearerToken(req);
    if (!accessToken) {
      return res.status(401).json({
        error: "A Discord access token is required.",
      });
    }

    const discordUser = await fetchVerifiedDiscordUser(accessToken);
    console.log("[analytics] Discord user verified", {
      discordUserId: discordUser.id,
      username: discordUser.username,
    });
    const {
      sessionId,
      platform = null,
      guildId = null,
      channelId = null,
    } = req.body || {};

    if (!sessionId || typeof sessionId !== "string") {
      return res.status(400).json({
        error: "A valid sessionId is required.",
      });
    }

    const result = await recordAppLaunch({
      sessionId,
      discordUserId: discordUser.id,
      discordUsername: discordUser.username || null,
      discordGlobalName: discordUser.global_name || null,
      platform: typeof platform === "string" ? platform : null,
      guildId: typeof guildId === "string" ? guildId : null,
      channelId: typeof channelId === "string" ? channelId : null,
    });

    return res.json({
      success: true,
      tracked: result.tracked,
      sessionId: result.sessionId,
      returningUser: result.returningUser,
      launchCount: result.launchCount,
    });
  } catch (error) {
    console.error("[analytics] Failed to record launch:", error);
    const status = Number(error.statusCode || 500);
    return res.status(status).json({
      error:
        status === 401
          ? "Discord authentication could not be verified."
          : "Unable to record app launch.",
    });
  }
});

app.post("/api/analytics/end", async (req, res) => {
  try {
    const { sessionId } = req.body || {};

    if (typeof sessionId === "string" && sessionId.length > 0) {
      await endAppSession(sessionId);
    }

    return res.json({ success: true });
  } catch (error) {
    console.error("[analytics] Failed to end session:", error);
    return res.status(500).json({
      error: "Unable to end analytics session.",
    });
  }
});

app.get("/api/analytics/stats", async (req, res) => {
  try {
    if (!requireAnalyticsAdmin(req, res)) return;
    return res.json(await getAppAnalyticsStats());
  } catch (error) {
    console.error("[analytics] Failed to load stats:", error);
    return res.status(500).json({
      error: "Unable to load analytics.",
    });
  }
});

app.get("/api/analytics/users", async (req, res) => {
  try {
    if (!requireAnalyticsAdmin(req, res)) return;
    const limit = Number(req.query.limit || 25);
    return res.json(await getRecentAppUsers(limit));
  } catch (error) {
    console.error("[analytics] Failed to load recent users:", error);
    return res.status(500).json({
      error: "Unable to load recent users.",
    });
  }
});

app.get("/health", (_req, res) =>
  res.json({ ok: true, name: "Wordfront Server" }),
);
app.get("/leaderboard", async (req, res) => {
  try {
    const limit = Number(req.query.limit || 10);
    res.json(await getLeaderboard(limit));
  } catch (error) {
    console.error("Leaderboard error:", error);
    res.status(500).json({ error: "Could not load leaderboard." });
  }
});

app.get("/matches/recent", async (req, res) => {
  try {
    const limit = Number(req.query.limit || 10);
    res.json(await getRecentMatches(limit));
  } catch (error) {
    console.error("Recent matches error:", error);
    res.status(500).json({ error: "Could not load recent matches." });
  }
});

app.get("/games", (_req, res) => {
  const openGames = [...games.values()]
    .filter((game) => game.status === "waiting")
    .map((game) => getPublicGame(game));
  res.json(openGames);
});

const pendingBotTurns = new Map();

async function maybeBotTurn(game) {
  if (!game?.id || game.status !== "active") return false;

  const next = game.players[game.currentTurnIndex];
  if (!next?.isBot) return false;

  if (pendingBotTurns.has(game.id)) {
    return pendingBotTurns.get(game.id);
  }

  const pendingTurn = new Promise((resolve) => {
    setTimeout(async () => {
      try {
        const current = game.players[game.currentTurnIndex];
        if (game.status !== "active" || !current?.isBot) {
          resolve(false);
          return;
        }

        botMove(game);
        io.to(game.id).emit("gameState", getPublicGame(game));
        await persistIfFinished(game);
        resolve(true);
      } catch (error) {
        console.error("[bot] Bot move failed:", error);
        game.log.unshift({
          type: "system",
          text: `Bot move failed: ${error.message}. Turn returned to player.`,
        });

        const humanIndex = game.players.findIndex((p) => !p.isBot);
        if (humanIndex >= 0) game.currentTurnIndex = humanIndex;

        io.to(game.id).emit("gameState", getPublicGame(game));
        resolve(false);
      } finally {
        pendingBotTurns.delete(game.id);
      }
    }, 650);
  });

  pendingBotTurns.set(game.id, pendingTurn);
  return pendingTurn;
}

io.on("connection", (socket) => {
  socket.emit("connected", { socketId: socket.id });

  socket.on("reattachSession", ({ gameId, playerId }, callback) => {
    try {
      const id = String(gameId || "").toUpperCase();
      const game = games.get(id);
      if (!game) throw new Error("Game not found.");
      const player = game.players.find((p) => p.id === playerId);
      if (!player) throw new Error("Player not found in game.");

      socket.join(game.id);
      socketToPlayer.set(socket.id, { gameId: game.id, playerId: player.id });
      callback?.({ ok: true, game: getPublicGame(game), playerId: player.id });
      io.to(game.id).emit("gameState", getPublicGame(game));
    } catch (error) {
      callback?.({ ok: false, error: error.message });
    }
  });

  socket.on("createGame", ({ name }, callback) => {
    try {
      const game = createGame({ hostName: name, solo: false });
      games.set(game.id, game);
      const player = game.players[0];
      socket.join(game.id);
      socketToPlayer.set(socket.id, { gameId: game.id, playerId: player.id });
      io.to(game.id).emit("gameState", getPublicGame(game));
      callback?.({ ok: true, game: getPublicGame(game), playerId: player.id });
    } catch (error) {
      callback?.({ ok: false, error: error.message });
    }
  });

  socket.on("joinGame", async ({ gameId, name }, callback) => {
    try {
      const game = games.get(String(gameId || "").toUpperCase());
      if (!game) throw new Error("Game not found.");
      const player = addPlayer(game, name);
      socket.join(game.id);
      socketToPlayer.set(socket.id, { gameId: game.id, playerId: player.id });
      io.to(game.id).emit("gameState", getPublicGame(game));
      callback?.({ ok: true, game: getPublicGame(game), playerId: player.id });
      maybeBotTurn(game);
    } catch (error) {
      callback?.({ ok: false, error: error.message });
    }
  });

  socket.on("soloGame", ({ name, botDifficulty = "medium" }, callback) => {
    try {
      const game = createGame({ hostName: name, solo: true, botDifficulty });
      games.set(game.id, game);
      const player = game.players[0];
      socket.join(game.id);
      socketToPlayer.set(socket.id, { gameId: game.id, playerId: player.id });
      io.to(game.id).emit("gameState", getPublicGame(game));
      callback?.({ ok: true, game: getPublicGame(game), playerId: player.id });
      maybeBotTurn(game);
    } catch (error) {
      callback?.({ ok: false, error: error.message });
    }
  });

  socket.on("playWord", async ({ placements }, callback) => {
    try {
      const session = socketToPlayer.get(socket.id);
      if (!session) throw new Error("You are not in a game.");
      const game = games.get(session.gameId);
      if (!game) throw new Error("Game not found.");
      playWord(game, session.playerId, placements);
      io.to(game.id).emit("gameState", getPublicGame(game));
      callback?.({ ok: true });
      await maybeBotTurn(game);
      io.to(game.id).emit("gameState", getPublicGame(game));
    } catch (error) {
      callback?.({ ok: false, error: error.message });
    }
  });

  socket.on("surrender", async (_payload, callback) => {
    try {
      const session = socketToPlayer.get(socket.id);
      if (!session) throw new Error("You are not in a game.");
      const game = games.get(session.gameId);
      if (!game) throw new Error("Game not found.");
      surrenderGame(game, session.playerId);
      io.to(game.id).emit("gameState", getPublicGame(game));
      await persistIfFinished(game);
      callback?.({ ok: true });
    } catch (error) {
      callback?.({ ok: false, error: error.message });
    }
  });

  socket.on("leaveGame", ({ gameId }, callback) => {
    try {
      const id = String(gameId || "").toUpperCase();
      if (id) socket.leave(id);
      socketToPlayer.delete(socket.id);
      callback?.({ ok: true });
    } catch (error) {
      callback?.({ ok: false, error: error.message });
    }
  });

  socket.on("disconnect", () => socketToPlayer.delete(socket.id));
});

setInterval(async () => {
  for (const game of games.values()) {
    if (game.status === "active") {
      io.to(game.id).emit("gameState", getPublicGame(game));
      await persistIfFinished(game);
    }
  }
}, 1000);

if (process.env.NODE_ENV === "production") {
  const clientDist = path.resolve(__dirname, "../../client/dist");
  app.use(express.static(clientDist));
  app.use((_req, res) => {
    res.sendFile(path.join(clientDist, "index.html"));
  });
}

await initDb();

httpServer.listen(PORT, () =>
  console.log(`Wordfront server running on http://localhost:${PORT}`),
);
