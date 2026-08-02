import { DiscordSDK } from "@discord/embedded-app-sdk";

let discordSdk = null;

export function isDiscordEmbed() {
  const params = new URLSearchParams(window.location.search);
  return (
    params.has("frame_id") ||
    params.has("instance_id") ||
    params.has("platform") ||
    window.location.hostname.endsWith("discordsays.com")
  );
}

export function getApiBaseUrl() {
  if (import.meta.env.VITE_API_BASE_URL) return import.meta.env.VITE_API_BASE_URL;

  // In production/Railway/Discord, use the same origin that served the app.
  // This keeps Socket.IO and API calls on the Railway domain instead of localhost.
  if (import.meta.env.PROD) return "";

  // Discord iframe also proxies to the same origin.
  if (isDiscordEmbed()) return "";

  // Local development fallback.
  return "http://localhost:3001";
}



function detectWordfrontPlatform() {
  const params = new URLSearchParams(window.location.search);
  const explicitPlatform = params.get("platform");
  if (explicitPlatform) return explicitPlatform;

  const userAgent = navigator.userAgent.toLowerCase();
  if (userAgent.includes("discord")) return "discord-desktop";
  if (window.self !== window.top || isDiscordEmbed()) return "discord-web";
  return "browser";
}

function createAnalyticsSessionId() {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }

  return `wf-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function recordDiscordLaunch({
  accessToken,
  guildId = null,
  channelId = null,
}) {
  const sessionId = createAnalyticsSessionId();

  try {
    const response = await fetch(`${getApiBaseUrl()}/api/analytics/launch`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId,
        platform: detectWordfrontPlatform(),
        guildId,
        channelId,
      }),
    });

    if (!response.ok) {
      const details = await response.text();
      throw new Error(`Analytics launch failed: ${response.status} ${details}`);
    }

    return await response.json();
  } catch (error) {
    console.warn("[analytics] Launch tracking unavailable:", error);
    return {
      tracked: false,
      sessionId: null,
      returningUser: false,
      launchCount: 0,
    };
  }
}

export function endDiscordAnalyticsSession(sessionId) {
  if (!sessionId) return;

  const payload = JSON.stringify({ sessionId });
  const url = `${getApiBaseUrl()}/api/analytics/end`;

  try {
    if (navigator.sendBeacon) {
      navigator.sendBeacon(
        url,
        new Blob([payload], { type: "application/json" })
      );
      return;
    }

    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Session end is best-effort and must never interrupt the game.
  }
}


export async function initDiscordActivity() {
  const clientId = import.meta.env.VITE_DISCORD_CLIENT_ID;

  if (!isDiscordEmbed()) {
    return { inDiscord: false, user: null, channelId: null, guildId: null, sdk: null };
  }

  if (!clientId) {
    throw new Error("Missing VITE_DISCORD_CLIENT_ID in client/.env");
  }

  discordSdk = new DiscordSDK(clientId);
  await discordSdk.ready();

  const { code } = await discordSdk.commands.authorize({
    client_id: clientId,
    response_type: "code",
    state: "",
    prompt: "none",
    scope: ["identify"],
  });

  const response = await fetch(`${getApiBaseUrl()}/api/auth/exchange`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Discord auth exchange failed: ${response.status} ${text}`);
  }

  const { access_token } = await response.json();
  const auth = await discordSdk.commands.authenticate({ access_token });

  const channelId = discordSdk.channelId ?? null;
  const guildId = discordSdk.guildId ?? null;
  const analytics = await recordDiscordLaunch({
    accessToken: access_token,
    guildId,
    channelId,
  });

  return {
    inDiscord: true,
    user: auth.user,
    channelId,
    guildId,
    sdk: discordSdk,
    analytics,
  };
}
