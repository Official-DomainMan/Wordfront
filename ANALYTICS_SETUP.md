# Wordfront Discord User Analytics

This integration tracks verified Discord users without trusting a user ID sent
by the browser. The server verifies the Discord OAuth access token through
Discord's `/users/@me` endpoint before storing the user.

## Tracked data

- Discord user ID
- Discord username and global display name
- First and most recent launch
- Total launch count
- Returning-user status
- Session start/end
- Platform
- Guild and channel IDs when available

## Railway setup

1. Confirm the Wordfront service has a PostgreSQL `DATABASE_URL`.
2. Add this private variable to the Wordfront service:

   `ANALYTICS_ADMIN_KEY=<a long random secret>`

3. Deploy the `user-analytics` branch.

The tables are created automatically by the existing `initDb()` startup flow.

## View summary statistics

Run in PowerShell:

```powershell
$headers = @{
  "x-analytics-key" = "YOUR_ANALYTICS_ADMIN_KEY"
}

Invoke-RestMethod `
  -Uri "https://YOUR-RAILWAY-DOMAIN/api/analytics/stats" `
  -Headers $headers
```

## View recent users

```powershell
$headers = @{
  "x-analytics-key" = "YOUR_ANALYTICS_ADMIN_KEY"
}

Invoke-RestMethod `
  -Uri "https://YOUR-RAILWAY-DOMAIN/api/analytics/users?limit=25" `
  -Headers $headers
```

Do not expose `ANALYTICS_ADMIN_KEY` in client code, GitHub, screenshots, or Discord.
