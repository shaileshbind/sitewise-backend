# Free hosting on one Oracle Cloud VM

Everything runs on an Oracle Cloud **Always Free** Arm VM with Docker Compose: Postgres 18 + pgvector, the backend API,
the worker, the dashboard and Caddy (HTTPS). It follows [docs/rag/DEPLOYMENT.md](../docs/rag/DEPLOYMENT.md), with an SSH
tunnel in place of the VPN for administrators.

| Who | Reaches | How |
| --- | --- | --- |
| Visitors, clients' servers | `https://API_DOMAIN/api/v1/*`, `/widget/*`, `/api/health` | Caddy (everything else on that host is 404) |
| Client users | `https://DASHBOARD_DOMAIN/portal/*` | Caddy (any other path redirects to `/portal`) |
| Administrators | the full dashboard and the backend's `/admin`, `/api/admin/*` | SSH tunnel to `127.0.0.1:3001` / `:3003` |
| Nobody from outside | Postgres | no published port |

AI stays on AWS Bedrock, which is billed per use on your AWS account; the hosting itself costs nothing.

## 1. Create the VM

1. Sign up at [cloud.oracle.com/free](https://cloud.oracle.com/free) (a card is needed to verify the account; Always Free
   resources aren't charged). Pick the home region carefully: Always Free Arm capacity is only in the home region.
2. **Compute → Instances → Create instance:**
   - Image: **Ubuntu 24.04** (aarch64).
   - Shape: **VM.Standard.A1.Flex**, **2 OCPU, 12 GB** (check the current Always Free allowance on the Free Tier page;
     reports say it was cut from 4 OCPU / 24 GB in June 2026).
   - Boot volume: 100 GB (Always Free includes 200 GB of block storage in total).
   - Add your SSH public key. If the console says "Out of capacity", retry later or in another availability domain.
3. **Networking → the VM's subnet → Security list → Add ingress rules:** TCP 80 and 443 from `0.0.0.0/0` (and UDP 443
   for HTTP/3). Keep SSH (22) open only to your own IP if you can.
4. Oracle's Ubuntu images also block ports in the VM's own firewall. On the VM:
   ```bash
   sudo iptables -I INPUT 6 -p tcp -m multiport --dports 80,443 -j ACCEPT
   sudo iptables -I INPUT 6 -p udp --dport 443 -j ACCEPT
   sudo netfilter-persistent save
   ```
5. DNS: two **A records**, `API_DOMAIN` and `DASHBOARD_DOMAIN` (e.g. `api.sitewise.example.com`,
   `app.sitewise.example.com`), pointing at the VM's public IP. If the domain is on Cloudflare, set them to
   **DNS only** (grey cloud) so Caddy can get its certificates and `RAG_TRUST_PROXY_HOPS=1` stays exact.

## 2. Install Docker and get the code

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER && newgrp docker

mkdir -p ~/sitewise && cd ~/sitewise
git clone https://github.com/shaileshbind/sitewise-backend.git
git clone https://github.com/shaileshbind/sitewise-frontend.git   # must sit next to sitewise-backend
```

(Private repositories: create a read-only deploy key or a fine-grained token for each and clone with it.)

## 3. Configure

```bash
cd ~/sitewise/sitewise-backend/deploy
cp .env.example .env
cp backend.env.example backend.env
chmod 600 .env backend.env
```

- **`.env`:** the two hostnames, your e-mail for Let's Encrypt, and two passwords from `openssl rand -hex 24`.
- **`backend.env`:**
  - `PAYLOAD_SECRET`: `openssl rand -hex 32`
  - `RAG_MASTER_SECRET`: `openssl rand -base64 32`
  - `RAG_ENCRYPTION_KEY`: `v1:` followed by `openssl rand -base64 32`
  - `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`: a dedicated IAM user whose only permission is
    `bedrock:InvokeModel` + `bedrock:InvokeModelWithResponseStream`. The VM isn't on AWS, so there is no IAM role.
  - Keep a copy of the three secrets somewhere safe, away from the server: without them the database's keys and
    encrypted values can't be used.

## 4. Start

```bash
cd ~/sitewise/sitewise-backend/deploy
docker compose up -d --build        # the first build takes several minutes on the Arm VM
docker compose ps                    # migrate: exited (0); the rest: running / healthy
docker compose logs worker | grep "worker started"
```

Create the first administrator (only works while there is none) from the VM itself:

```bash
curl -sS -X POST http://127.0.0.1:3003/api/users/first-register \
  -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"<a long password>"}'
curl -sS http://127.0.0.1:3003/api/ready     # check "rls": true
```

Then check `https://API_DOMAIN/api/health` and `https://DASHBOARD_DOMAIN/portal/login` from your own computer.

## 5. Use the admin dashboard (SSH tunnel)

```bash
ssh -N -L 3001:127.0.0.1:3001 -L 3003:127.0.0.1:3003 ubuntu@<VM public IP>
```

Leave it running and open <http://localhost:3001> (the dashboard: clients, websites, keys, crawls). Then do the smoke
test in [DEPLOYMENT.md §4](../docs/rag/DEPLOYMENT.md), with `https://API_DOMAIN` as the platform address in embed
snippets and in `NEXT_PUBLIC_AI_SEARCH_API` (`https://API_DOMAIN/api/v1`) on the sites that use it.

## 6. Update

```bash
cd ~/sitewise/sitewise-backend && git pull
cd ../sitewise-frontend && git pull
cd ../sitewise-backend/deploy
docker compose exec postgres pg_dump -U postgres -Fc rag_ai_search > ~/backup-$(date +%F).dump   # before migrations
docker compose up -d --build        # migrate runs first; backend and worker restart after it
docker image prune -f
```

## 7. Backups

The database lives in the `sitewise_pgdata` Docker volume on the VM's disk. A nightly dump (`crontab -e`):

```
0 3 * * * cd ~/sitewise/sitewise-backend/deploy && docker compose exec -T postgres pg_dump -U postgres -Fc rag_ai_search > ~/backups/rag-$(date +\%F).dump && find ~/backups -name 'rag-*.dump' -mtime +14 -delete
```

(`mkdir ~/backups` first.) Copy them off the VM now and then, e.g. to Oracle Object Storage (Always Free includes
20 GB) or your own machine with `scp`. Restore into an empty database with `pg_restore -U postgres -d rag_ai_search`.

## Things to know

- **Idle reclaim:** Oracle may reclaim Always Free instances that stay almost idle for a week. Crawls and searches
  usually keep it above that; upgrading the account to Pay As You Go (still free within the Always Free limits)
  stops reclaiming.
- **Chromium's sandbox** is off in the worker (`CRAWLER_RENDER_SANDBOX=false`) because Docker's default seccomp
  profile blocks it; the worker container is locked down instead (non-root, no capabilities, read-only).
- **Payload's `/admin`** is reachable only through the tunnel. Its login checks the request's origin against
  `PUBLIC_SERVER_URL`, so signing in there through `localhost` may be refused; administrators work in the dashboard,
  and the first one is created with the `curl` above.
- **Memory:** about 3–4 GB in use with rendering on (Postgres, two Next.js servers, the worker with Chromium). Each
  extra `CRAWLER_RENDER_CONCURRENCY` adds about 200 MB.
