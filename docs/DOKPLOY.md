# Deploy Scorch on Dokploy (zero-downtime updates)

Scorch is the site that was Combust (and, briefly, Loop). The Dokploy application, its volume and the repository keep their `combust` names: the volume holds the ledger, so it must not be renamed. Only `SITE_NAME` and the domain change: `scorch.one` is added in **Domains** next to the old `combust.one`, which can be removed once nobody uses it.

The app is one Docker image (the [`Dockerfile`](../Dockerfile) at the repo root): a Node server for the site, the API and the strike worker. The ledger of callouts and strikes is a SQLite file on a Docker volume, so there is no database service to run.

Deploy it as a Dokploy **Application**, not a Compose service. Compose stops the old server before it starts the new one. An Application is a Swarm service, which can start the new one first.

## What happens on an update

1. **Build.** Dokploy builds the new image while the old version keeps serving. The build type-checks the code and runs the tests; if anything fails, nothing changes.
2. **Standby.** The new container starts, reads the pool and serves the site from the shared ledger. It does not strike: exactly one server holds the worker lock (`data/<mint>.lock`), and the old one still has it. Its health check counts standby as healthy.
3. **Hand-over.** Swarm stops the old container. It finishes the step it is on (7 seconds at most), releases the lock, keeps answering while traffic moves, then closes. The new server takes the lock within a quarter of a second.
4. **Open pages keep working.** Pages poll the API and pick up the new server by themselves. When the site's files changed, an open page reloads itself into the new version.
5. **Rollback.** If the new version does not become healthy, Swarm puts the previous one back.

Strikes are safe even if the old server is killed outright. The kernel releases the lock when a process dies, every signature is on disk before it is broadcast, and the new server settles anything in flight before it sends something new. A callout posted during the hand-over is read by the new server on its first poll.

## Set up

1. **Application.**
   - **Create Service → Application**, name it `combust`.
   - **General:** provider **GitHub**, repository `haiderlikesrust/combust`, branch `master`. The Dokploy GitHub app needs access to this repository. A plain **Git** provider with `https://github.com/haiderlikesrust/combust.git` also works, without deploys on push.
   - **Build Type:** Dockerfile. **Dockerfile Path** `Dockerfile`, **Docker Context Path** `.`.
2. **Volume.** In **Advanced → Volumes**, add a **Volume Mount** before the first deploy:

   | Volume name | Mount path | Holds |
   |---|---|---|
   | `combust-data` | `/app/data` | The ledger of callouts and strikes, and the worker lock. **Without it, every update forgets what was burned and who is cooling down.** |

   It must be a local volume on one node. The lock does not work over NFS or other network storage. If your Swarm has more than one node, pin the service in **Cluster Settings → Swarm Settings → Placement**:
   ```json
   { "Constraints": ["node.role==manager"] }
   ```
3. **Environment.** Paste [`deploy/dokploy.env.example`](../deploy/dokploy.env.example). With `MINT` empty the first deploy is the public demo. These are runtime values: never put them in **Build-time Arguments**.
4. **Domain.** In **Domains**, add `scorch.one`: path `/`, container port **3000**, HTTPS with Let's Encrypt. Point the domain's DNS A record at the VPS first, or the certificate cannot be issued. For `www.scorch.one`, add it the same way plus a "www to non-www" redirect under **Advanced → Redirects**.
5. **Zero-downtime settings.** In **Advanced → Cluster Settings**:
   - **Replicas:** `1`.
   - **Swarm Settings** (forms in Dokploy 0.31; older versions take the same values as JSON):

     | Section | Parallelism | Delay | Failure action | Monitor | Max failure ratio | Order |
     |---|---|---|---|---|---|---|
     | Update Config | 1 | 0 | Rollback | 60000000000 | 0 | **Start First** |
     | Rollback Config | 1 | | Pause | 60000000000 | | Start First |

     As JSON, for versions that ask for it:
     ```json
     { "Parallelism": 1, "Delay": 0, "FailureAction": "rollback", "Monitor": 60000000000, "MaxFailureRatio": 0, "Order": "start-first" }
     ```
     ```json
     { "Parallelism": 1, "Delay": 0, "FailureAction": "pause", "Monitor": 60000000000, "MaxFailureRatio": 0, "Order": "start-first" }
     ```
   - **Health Check:** leave empty. The image has its own.
   - Durations are in nanoseconds (60000000000 = 60 s).
6. **Deploy**, then open `https://scorch.one/api/health`. It should show `"ok": true`, `"state": "active"` and `"mode": "demo"` (or `"dry-run"` once `MINT` is set).
7. **Backups.** Schedule a volume backup of `combust-data`. It is the record of every burn.
8. **Autodeploy** only fires with the GitHub provider. Think twice before using it once the creator key is in the environment: a push to `master` would then run on the server that holds the wallet.

## Check an update yourself

Leave this running while you click **Deploy**. It should print only `200`:

```bash
while true; do curl -s -o /dev/null -w '%{http_code} %{time_total}s\n' https://scorch.one/api/state; sleep 0.3; done
```

The new container logs `[leader] standby`, then `[leader] active`. The old one logs `[shutdown] worker handed over`.

## Go live

1. **Dry run.** Set `MINT`, `CREATOR_WALLET` and a paid `RPC_URL`, keep `LIVE=false`, redeploy. The site now shows the real callouts and the real pool, and works every strike out without sending anything.
2. **Check.** In the application's terminal: `npm run doctor`. It simulates the fee claim and a buyback and signs nothing. Fix anything marked `FIX`. Read the pool line: SOL already in the wallet above `SOL_RESERVE` counts as pool.
3. **Key.** Type `CREATOR_SECRET_KEY` into the Environment tab yourself, set `LIVE=true`, redeploy. Use a wallet that created only this coin.
4. Check the first buy and burn on Solscan from the links on the site. Start with a small pool.

To stop strikes, set `LIVE=false` and redeploy. The ledger keeps everything that happened.

## When callouts are not read

pump.fun's callout feed, and gmgn, which Scorch falls back to, refuse many datacenter addresses. When neither answers, the site shows a banner saying callouts are not being counted, and nothing burns.

In the application's terminal, `npm run check:callouts` asks each one once and prints what came back: `OK`, or the exact status and the start of the answer, and whether the request went direct or through `PROXY_URL`.

Set `PROXY_URL` to a residential proxy (`http://user:password@host:port`, or `socks5://…`) in **Environment** and redeploy. Only the feed and gmgn go through it; the chain, Jupiter and pump.fun's account lookups stay direct. The address is never logged. Without `PROXY_URL` the app runs exactly as before and reads directly.

## When an update does not take

If the site still shows the old version after a deploy, the new container stopped and Swarm kept the old one: the Docker Terminal lists it as **exited**. Open its logs. A bad setting is named on the `[settings]` lines, for example `MINT is not a Solana address`. Fix it in **Environment**, save, and deploy again. Secret keys are never printed there.

## Rules that keep updates seamless

- **One replica.** A second would only stand by.
- **Ledger changes must be additive.** Both versions share the file during an update, and a rollback runs old code on the new schema. Add columns or tables; don't rename or drop in the same release.
- **Never mount `combust-data` into another app, and do not rename it.** A new, empty volume is a lost ledger.
- **Changing `MINT` starts a new ledger.** Each coin has its own file on the volume, named after its mint.
- **Settings are read at start,** so a change needs a redeploy, which goes through the same hand-over.

Reference: [Dokploy zero downtime](https://docs.dokploy.com/docs/core/applications/zero-downtime), [Dokploy advanced settings](https://docs.dokploy.com/docs/core/applications/advanced).
