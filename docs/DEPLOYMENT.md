# Deploying FlowForge

FlowForge runs as one Docker Compose stack on a single Linux server:

```mermaid
flowchart LR
  B[Browser] -- HTTPS :443 --> C[Caddy<br/>web container]
  C -- static files --> C
  C -- /api/* --> A[api]
  A --> PG[(postgres)]
  A --> R[(redis)]
  W[worker] --> PG
  W --> R
```

| Service | Image | Role |
|---|---|---|
| `web` | `apps/web/Dockerfile` | Caddy: serves the built React app, proxies `/api` to the API, gets and renews the HTTPS certificate |
| `api` | `apps/server/Dockerfile` | REST + SSE + webhooks |
| `worker` | same image, different command | Executes tasks, plus the reconciler, cron scheduler and retention sweep |
| `migrate` | same image | One-shot: applies migrations, then exits. `api` and `worker` wait for it |
| `postgres`, `redis` | official images | Data in named volumes |

**Why one origin?** The refresh-token cookie is `SameSite=Strict; Path=/api/auth; Secure`. Serving the
UI and the API from the same domain (as Vite's proxy does in development) means no CORS and a cookie
that just works. The cookie is `Secure`, so production must be HTTPS, and Caddy handles that.

## 1. Get a server

Anything that runs Docker with ports 80 and 443 open works. 2 vCPU / 4 GB RAM is comfortable, and 2 GB is enough for a demo.

**Azure for Students** (free credit, no credit card) is a good choice:

1. Sign up at <https://azure.microsoft.com/free/students> with your college email.
2. Create a **Virtual Machine**: Ubuntu 24.04 LTS, size `B2s` (2 vCPU, 4 GB), SSH key authentication.
3. Under **Networking**, allow inbound ports **22, 80, 443**.
4. Note the public IP address.

Alternatives: DigitalOcean (GitHub Student Pack credit), Hetzner, AWS EC2, Oracle Cloud free tier.

## 2. Point a domain at it

Caddy needs a real hostname to get a Let's Encrypt certificate.

- **Own a domain** (e.g. a free `.me` domain from the GitHub Student Pack via Namecheap): add an
  **A record** such as `flowforge.yourdomain.me` → the server's IP.
- **No domain?** Azure gives every VM a free DNS name: VM → Overview → *DNS name* → set a label, e.g.
  `flowforge-demo.centralindia.cloudapp.azure.com`. Use that as `DOMAIN`.

## 3. Install Docker on the server

```bash
ssh azureuser@<server-ip>
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER && exit     # log in again so the group applies
```

## 4. Configure and start

```bash
ssh azureuser@<server-ip>
git clone https://github.com/nishant-143/flowforge.git && cd flowforge
cp .env.production.example .env.production
nano .env.production        # set DOMAIN, then generate the three secrets with the commands shown
docker compose -f docker-compose.prod.yml --env-file .env.production up -d --build
```

The first build takes a few minutes. Then open `https://<DOMAIN>` and create an account.

Check it:

```bash
docker compose -f docker-compose.prod.yml ps               # migrate "exited (0)", everything else "running"
docker compose -f docker-compose.prod.yml logs -f api worker
docker compose -f docker-compose.prod.yml exec api node -e "fetch('http://localhost:4000/ready').then(r=>r.text()).then(console.log)"
```

> **Keep `CREDENTIALS_ENCRYPTION_KEY` safe.** If you lose it, every stored credential becomes unreadable. To
> rotate it, put the old key in `CREDENTIALS_PREVIOUS_KEYS` and set a new one.

## 5. Update to a new version

```bash
cd flowforge && git pull
docker compose -f docker-compose.prod.yml --env-file .env.production up -d --build
```

`migrate` runs again first. Workers get `SIGTERM` and drain in-flight tasks (up to 30 s) before
stopping, and tasks interrupted anyway are recovered by the reconciler.

## Scaling workers

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production up -d --scale worker=3
```

Workers coordinate only through Redis and Postgres, so no other change is needed.

## Backups

```bash
docker compose -f docker-compose.prod.yml exec postgres pg_dump -U flowforge flowforge | gzip > backup-$(date +%F).sql.gz
```

## Production settings worth knowing

Set in `docker-compose.prod.yml`, change there if needed:

| Setting | Value | Why |
|---|---|---|
| `HTTP_TASK_ALLOWED_CIDRS` | empty | HTTP tasks can reach **only public addresses**. Never allow private ranges on a shared server |
| `TRUST_PROXY_HOPS` | `1` | Caddy is the one proxy, so rate limits see the real client IP |
| worker `mem_limit` | `1g` | Backstop for the JSONata sandbox. On some hosts V8 does not enforce the per-thread heap limit, and the 2 s transform timeout is then the main guard |
| Redis `noeviction` + AOF | on | BullMQ jobs must never be evicted and should survive a restart |
