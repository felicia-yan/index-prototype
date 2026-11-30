# Index prototype

A clickable demo of Index. Index reads what teams already wrote. When that is not enough, one person gets a card with a draft. They confirm it, correct it, or pass it on. The next ask uses what they confirmed.

It is a static site: `index.html`, `icons/`, and `people/`. There is no build step and no server account. The company, people, and files are fictional. Reloading the page restores the sample.

## Questions the demo can answer

- What was the final decision on the permissions API? A card is already waiting on the home page.
- Is history sync on in incognito?
- What's the stopping rule for the onboarding checklist?
- What did we decide about the permissions architecture?
- When are background tabs discarded?

Anything else can still be sent as a card with no draft. The recipient has to write the answer before it can be confirmed.

## Accounts

With a Supabase project, people create accounts with email and password. Each account has its own Index: its own folders, GitHub repos, Slack, known answers, and cards. A new account starts with a short setup screen (a folder, a repo, and/or Slack, plus your name), and anyone can skip it.

1. At [supabase.com](https://supabase.com), create a project.
2. Under **Authentication**, **Providers**, keep **Email** on. For a demo, turn off **Confirm email**, so new accounts can sign in right away.
3. From **Project Settings**, **API**, copy the Project URL and the anon (publishable) key into `SUPABASE_URL` and `SUPABASE_ANON_KEY` in `.env`. Restart Index.
4. Create your own account first. The first account to sign up is the owner. It keeps everything already set up: the sources in `.env` (folders, `GITHUB_REPOS`, Slack tokens) and the answers and cards in `.index-data`. To choose the owner by email instead, set `INDEX_OWNER_EMAIL`.

Supabase only handles sign-in. Each account's sources, answers, and pasted tokens stay on the Index server, under `.index-data/accounts/`. Each account needs its own Slack app: two accounts using the same app tokens would split Slack's button clicks between them.

Without Supabase, `INDEX_PASSWORD` (and optionally `INDEX_USERNAME`) gives one shared login. Without either, a local Index needs no sign-in.

## Use your own folder

`server.mjs` runs Index against one or more folders on your machine. It reads text files (Markdown, txt, csv, json, yaml, html) and answers your questions from them. With an Anthropic API key, Claude drafts the answer, cites the passages, and points out files that disagree or look out of date. Answers you file are saved in `.index-data/known.json`, and asking the same question again returns them.

```bash
npm install
cp .env.example .env   # then set ANTHROPIC_API_KEY
npm start -- ~/Documents/notes ~/code/specs
```

Then open http://localhost:8732. You can also add and remove folders from the Sources panel on the home page. The list is saved in `.index-data/folders.json`, and Index won't take your whole home folder. The server listens only on localhost. Passages are sent to the Claude API when you ask a question, and nothing else leaves your machine. Without a key, asks show the passages that match best. To use the sample company again, uncheck My folder in Settings.

### GitHub

Add repos in Settings (as `owner/repo` or a github.com link), or list them in `GITHUB_REPOS`. Index reads each repo's README, docs, RFCs, and other text files, plus its 100 most recently updated issues and pull requests with their comments. Evidence from GitHub links back to the file or thread. Press Sync now in Settings to pull the latest.

For private repos, set `GITHUB_TOKEN` in `.env` to a fine-grained token with read-only Contents, Issues, Pull requests, and Metadata access. Without a token, public repos still work, but GitHub allows only 60 requests an hour, so Index reads at most 20 docs and 30 issues per repo.

### Slack

Index reads the Slack channels you invite it to, and sends cards to the person who knows as a direct message. They can Confirm, Correct, or pass it on (Not me) from Slack, and what they confirm becomes the known answer. Index uses Socket Mode, so it still runs only on localhost.

1. At [api.slack.com/apps](https://api.slack.com/apps), choose **Create New App**, then **From a manifest**. Pick your workspace and paste [slack-manifest.yml](slack-manifest.yml).
2. Choose **Install to Workspace**. Copy the **Bot User OAuth Token** (`xoxb-…`) into `SLACK_BOT_TOKEN` in `.env`.
3. Under **Basic Information**, go to **App-Level Tokens** and generate one with the `connections:write` scope. Put it (`xapp-…`) in `SLACK_APP_TOKEN`.
4. Set `YOUR_NAME` so cards say who asked. Restart Index.
5. In each channel Index should read, type `/invite @Index`. Then press **Sync now** under Settings, then Slack.

Cards follow what PMs told us in interviews:
- Each card reads "Asked on behalf of" you, and never has a deadline.
- One person gets at most 2 cards a day (`CARD_DAILY_LIMIT`). Extra cards wait until 9:00 the next morning, and go out together as one message.
- A new question for someone who still has an open card joins that same message, so they don't get a second ping.
- The same question is never asked twice while a card for it is open.
- Claude says when a card isn't needed, for example when the files already answer it.
- Two wordings alternate (A/B). Settings shows team-wide numbers only: the share of cards answered within 24 hours, and each wording's answer count.

Index reads the last 30 days of each channel (`SLACK_DAYS`), up to 1,000 messages and 60 threads per channel. Each thread becomes one passage, and other messages are grouped by day. Only the person a card was sent to can answer it. Cards are saved in `.index-data/cards.json`.

## Host it

To run Index on a server your team can open, see [docs/hosting.md](docs/hosting.md). It uses the [Render blueprint](render.yaml). On the hosted server, the sample company is public, My data is behind a shared password (`INDEX_PASSWORD`), and folders are uploaded from the browser.

## Run the sample only

```bash
python3 -m http.server 8731
```

Then open http://localhost:8731.

## Check

The scripted drive is `.agents/skills/verify-index/scripts/drive.mjs`. It needs Chrome and Playwright.

```bash
PLAYWRIGHT_PATH=/Users/Diego/duna-realization-engine/node_modules/playwright/index.js \
  node .agents/skills/verify-index/scripts/drive.mjs
```

## Deploy on Vercel

Import the repo and pick the **Other** framework preset. Leave the build command empty and set the output directory to the repo root.

Fonts: Figtree and Newsreader from Google Fonts. Portraits: Unsplash.
