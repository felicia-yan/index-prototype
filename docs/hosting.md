# Hosting Index on Render

The hosted Index is the same `server.mjs`, running on Render instead of your laptop.

- **The sample company is public.** Anyone with the link can sign in and try the demo.
- **My data needs the password** (`INDEX_PASSWORD`). Without it, the server tells the page only that it's locked.
- **Folders are uploaded from the browser.** The server never reads its own disk, and you can't add folders by path.
- **GitHub and Slack work the same as locally.** Slack still uses Socket Mode, so the Slack app needs no changes.
- **Uploads, known answers, cards, and the repo list** live on a 1 GB persistent disk at `/var/data`.

## Deploy (about 10 minutes)

1. Push this repo to GitHub. Render deploys from it.
2. At [render.com](https://render.com), choose **New**, then **Blueprint**, and pick `felicia-yan/index-prototype`. Render reads [render.yaml](../render.yaml).
3. Fill in the values it asks for:
   - `INDEX_PASSWORD`: the password you'll share with your team.
   - `ANTHROPIC_API_KEY`
   - `SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN`: the same tokens as in your local `.env`.
   - `YOUR_NAME`, and `GITHUB_TOKEN` if the repo becomes private.
4. Choose **Apply**. The first deploy takes a few minutes. You get a URL like `https://index-xxxx.onrender.com`.
5. Open it, sign in, switch to **My data**, enter the password, and in **Settings** choose **Upload folder…** with `~/Desktop/index-team`.

The blueprint uses Render's Starter plan, because a persistent disk needs a paid plan. On the free plan, the server forgets uploads and answers every time it restarts or sleeps.

## Don't run local and hosted with the same Slack app at once

Slack sends each button click to only one of the open Socket Mode connections. If Index runs on your laptop and on Render with the same `SLACK_APP_TOKEN`, a teammate's Confirm can land on the copy that never sent that card, and nothing happens. Stop the local one (Ctrl+C) while the hosted one is up, or make a second Slack app for local testing.

## Moving your local data

The hosted server starts empty. To bring known answers along, copy `.index-data/known.json` to the disk with Render's shell (**Shell** tab: paste the file into `/var/data/known.json`), then restart the service. Local folder paths don't carry over. Upload those folders instead.

## Point the landing page at it

The marketing site on Vercel stays as it is. To send "Sign in" there to the hosted app, link it to the Render URL, or give the Render service a custom domain like `app.yourdomain.com` under **Settings**, then **Custom Domains**.
