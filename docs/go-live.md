# Putting the demo online

You need accounts on GitHub, Neon and Render. Each step that creates or publishes something is yours to approve. Never paste a connection string or key into a chat, a file or a commit.

## 1. Code on GitHub

Create a public repository called `retrybell` and push the code. Wait for both jobs in the "Checks" workflow to pass.

## 2. Database on Neon

1. Create a project called `retrybell` in Frankfurt, with PostgreSQL 16 or newer.
2. Copy the **direct** connection string, not the pooled one. The migrations need it.

## 3. Render

1. Choose New, then Blueprint, and pick the repository. Render reads `render.yaml`.
2. Paste the Neon connection string when Render asks for `DATABASE_URL`.
3. Render creates the web service and a free Key Value store, and makes the encryption key itself.

Render allows one free Key Value store for each workspace. If you already have one, this step fails.

## 4. Check the live site

1. Open the address. The first visit can take about a minute, because free services sleep after 15 minutes without visitors.
2. Open the demo, send an event to Studio Nine, and watch it miss twice and then arrive.
3. Check that limits count real visitors. Send a wrong password 11 times: the last answer must be 429. Then send one more with a made-up `cf-connecting-ip` header. It must be refused, with 403 from Cloudflare or 429 from Retrybell. If it is 401, visitors can invent their address: remove `VISITOR_ADDRESS_HEADER` in Render.
4. In Render, restart the Key Value store and send another event. It must still arrive.

## Costs

Everything here uses free plans. Three things to know:

- Free hours are shared by all your Render projects, 750 a month.
- While the service is awake it asks the database for due work every 10 seconds, so Neon stays awake too. Do not add a monitor that keeps the site awake all day.
- Render bills for outgoing data above the free amount. The demo's limits keep it far below that.
