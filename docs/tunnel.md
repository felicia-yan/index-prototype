# Running the full flow on the Vercel link

The Vercel site is only the page. Everything else (sign-in, folders, GitHub, Slack, Claude) runs in Index on your laptop. A Cloudflare tunnel gives your laptop a public address, and Vercel forwards `/api` requests to it.

```
index-prototype.vercel.app  →  /api/*  →  Cloudflare tunnel  →  Index on localhost:8732
```

## One-time setup

1. Install cloudflared:
   ```bash
   brew install cloudflared
   ```
2. In `.env`, allow the Vercel site to call Index:
   ```
   INDEX_ALLOWED_ORIGINS=https://index-prototype.vercel.app,https://index-prototype-*.vercel.app
   ```

## Every time you demo

1. Start Index in one terminal tab:
   ```bash
   npm start
   ```
2. Start the tunnel in a second tab:
   ```bash
   npm run tunnel
   ```
   It prints a `https://….trycloudflare.com` address and updates `vercel.json` to point at it.
3. If it says it updated `vercel.json`, push it:
   ```bash
   git add vercel.json && git commit -m "Point Vercel at the tunnel" && git push
   ```
   Vercel redeploys in about a minute. If it says `vercel.json already points here`, skip this step.
4. Check it works:
   ```bash
   curl -s https://index-prototype.vercel.app/api/status
   ```
   You should see JSON starting with `{"locked":true`. An error or HTML page means the tunnel is down or Vercel hasn't redeployed yet.

## Keep in mind

- Both tabs must stay open and your laptop awake. If either stops, the Vercel link shows the landing page but sign-in fails.
- The free tunnel gets a new address every time it starts, so after any restart of `npm run tunnel`, repeat step 3.
- Restarting Index (`npm start`) does not change the address. Only the tunnel does.
- Only the Vercel site can call Index through the tunnel. Requests from other sites are refused.
- Anyone with the link can create an account. New accounts can only upload files and never see your folders, GitHub token, or Slack.

## Before a demo

Stop Index first, then:

```bash
npm run demo:reset && npm start
```

```bash
npm run slack:clear
```

The tunnel can stay running through this.
