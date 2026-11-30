# Index demo, about 90 seconds

You're signed in as **Carolyn Lee** (design). Felicia Yan (you, in Slack) is the teammate who'll answer.

## Before you start

- Stop Index, then `npm run demo:reset && npm start`. This clears answers and cards and brings back the setup popup, Carolyn's two questions, and the overlaps. Slack stays connected.
- Clear the Index DM in Slack, and keep Slack open next to the browser.
- Open http://localhost:8732. Stay signed out.

## The demo

| Time | Do | Say |
|---|---|---|
| 0:00 | Landing page, then **Sign in** as `carolynlee`. | "PMs find out what other teams decided too late. Index keeps that knowledge current." |
| 0:10 | In **Connect your sources**, choose **Choose folder…** and pick `index-team`. **Add** `felicia-yan/index-prototype`. Slack is already connected. Choose **Done**. | "Connect the folder, the repo, and Slack. That's it." |
| 0:25 | **Needs you:** Diego's question already has a draft. Choose **Confirm**. | "Teammates ask me too. One click, and my answer becomes the team's known answer." |
| 0:35 | **Overlaps:** point at reminder timing versus Itai's metric. Point at the red **out of date** flag on Beta metrics. | "Index spots where plans collide, and flags docs that fell behind." |
| 0:45 | Ask **How long before a card reminder is sent?** | "The files disagree, so the person who decides gets one card, not a meeting." |
| 0:55 | Felicia is the suggested tag. Choose **Send card on Slack**. | |
| 1:05 | In Slack, as Felicia, reply **24 hours. Itai will update the metric.** | "She answers in her own words, right in Slack." |
| 1:15 | Back in Index, ask the same question again. It's answered from Felicia's reply. | "Next time anyone asks, Index already knows. No second ping." |
| 1:25 | End. | "Index: cross-team knowledge that stays up to date." |

Drafted answers, out-of-date detection on new asks, and reading Slack replies all need `ANTHROPIC_API_KEY` in `.env`. Without it, asks show the matching passages instead, and a Slack reply files as is.
