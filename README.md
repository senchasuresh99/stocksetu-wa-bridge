# StockSetu 24/7 Cloud WhatsApp Bridge

Runs `whatsapp-web.js` + Chromium 24/7 so StockSetu Mobile Web (`https://stocksetunew.netlify.app`) and Desktop share one always-on WhatsApp session, live Auto-Reply Bot, and Storefront Order Queue.

## Deploy on Render (Blueprint)
1. Push this folder to a private GitHub repository.
2. In Render Dashboard -> **New +** -> **Blueprint**, select the repository (`render.yaml` configures Docker, `/data` persistent disk, Singapore region, and auto-generates `WA_BRIDGE_SECRET`).
3. Once deployed, copy the HTTPS URL (e.g. `https://stocksetu-wa-bridge.onrender.com`) and the `WA_BRIDGE_SECRET` from Render -> Environment.
4. Paste both inside StockSetu -> **Dashboard -> WA Bot / Orders -> 24/7 Cloud Bridge Server** and tap **Save & Connect**.

## Deploy on Any Linux VPS (Docker)
1. Edit `WA_BRIDGE_SECRET` in `docker-compose.yml`.
2. Run: `docker compose up -d --build`
3. Put Caddy or Nginx with HTTPS in front of port `3001`, then enter your `https://` URL and secret in StockSetu.
