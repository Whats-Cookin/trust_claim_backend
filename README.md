# Linked Trust Backend

This is an implementation of the OpenTrustClaims schema from https://github.com/blueskyCommunity/OpenTrustClaims/blob/main/open_trust_claim.yaml, and is the backend powering https://live.linkedtrust.us and [dev server](https://dev.linkedtrust.us)

trust_claim_backend is a Node application for adding Claims, and for presenting Nodes and Edges derived from claims in it

To generate Nodes and Edges from Claims it is also necessary to run [trust-claim-data-pipeline](https://github.com/Whats-Cookin/trust-claim-data-pipeline)

## API Documentation

**Interactive API documentation is available at `/api/docs` when the server is running.**

- Development: http://localhost:3000/api/docs
- Production: https://live.linkedtrust.us/api/docs

The documentation includes:
- All endpoints (legacy v3 and modern v4)
- Request/response schemas
- Authentication details
- Try-it-out functionality

See [SWAGGER_SETUP.md](./SWAGGER_SETUP.md) for more details.

## ATProto Integration & SDK

The **[claim-atproto](https://github.com/Cooperation-org/claim-atproto)** repository is the TypeScript SDK for `com.linkedclaims.claim` on ATProto. Its README is the main place for **reading and writing claims**, the **AppView** architecture (how this backend indexes Jetstream and deduplicates by `claimAddress`), the **lexicon schema**, LinkedTrust HTTP helpers (`/api/atproto/*`), OAuth (`com.linkedclaims.authFull`), and Node.js examples.

## Concepts

Claim: a signed set of structured data with the raw claim or attestation, often signed on front end by the user's DID
Node: an entity that a claim is about. This is created in the app as a view of what a claim is about.
Edge: a representation of a claim that relates to a Node or connects two Nodes. Created in the app as a view of a claim.

## Branches

| Branch | Runs on | How it moves |
|---|---|---|
| `dev` | https://dev.linkedtrust.us | all work is pushed here first |
| `main` | https://live.linkedtrust.us | a release: `git push origin origin/dev:main` |

- Those are the only two branches that run anywhere. Same in `trust_claim` and `trust_claim_backend`; release both together.
- `main` only ever moves to a commit that is on `dev`. Never commit to `main`, and never make a side branch or copies of
  commits for live. Work that isn't ready stays off `dev`, on a branch of its own.
- If that push is refused, something is on `main` that isn't on `dev`: merge it into `dev` first. Don't force.
- Releasing deploys. Nobody builds, pulls, copies or restarts by hand on live.

## Dev Server (VM 200 — dev.linkedtrust.us)

Repo is checked out at `/opt/shared/repos/trust_claim_backend/`. Runs as a systemd service.
This server runs `dev`, never `main` or any other branch.

**If you're already on the dev server:**

```bash
cd /opt/shared/repos/trust_claim_backend
git checkout dev
git pull --ff-only
npm run build
sudo systemctl restart tmp-trustclaim-dev-backend.service
```

**If you're not on the dev server:**

```bash
ssh <your-user>@dev.linkedtrust.us
# then same commands as above
```

Service: `tmp-trustclaim-dev-backend.service` (runs `build/index.js` on port 9000)

## Production (VM 508 — live.linkedtrust.us)

Runs via PM2 on VM 508 (10.0.0.158).

After a release GitHub runs `.github/workflows/checks.yml`; when it passes, the server builds both repos, swaps them in, restarts, opens the main pages, and puts the previous build back if one doesn't open (`scripts/deploy-live.sh`, every minute from cron).

- What happened: `/data/deploy/deploy.log`. What is live: `git -C /data/trust_claim_backend log -1`
- A migration is never applied by a deploy: the deploy holds until it is in the database. Run it from the live server, over
  the network, never by ssh to the database host. `trust_node` is the app's user; `trust_admin` owns `Claim` and `Node`.
  Run the file with `psql`, then `npx prisma migrate resolve --applied <name>`.
- Stop deploys: `touch /data/deploy/paused`. Don't edit or build in `/data/trust_claim_backend` or `/data/trust_claim`: a deploy holds while they have changes.

## Request views

A person asks with a link, someone answers, both keep the finished piece, and nobody needs an account.
Each view is one definition in `src/views`: its route, its words, its colors, the claim type it saves, stars or not, its example.

| View | Route | Saved as |
|---|---|---|
| Endorsement | `/endorsement` | `ENDORSES` |
| Testimonial for a business | `/testimonial` | `rated` with stars, `ENDORSES` without |
| Testimonial for a nonprofit | `/testimonial-nonprofit` | `ENDORSES` |
| Recommendation letter | `/letter` | `ENDORSES`, with the PDF as evidence |

Every view has the same pages:

| Address | Page |
|---|---|
| `/endorsement` | ask |
| `/endorsement/<token>` | the link that gets sent: where the other person writes and signs, whoever opens it, the asker included |
| `/endorsement/<token>/mine` | the asker's own page: their link and their answers. Without their key it opens the link that gets sent |
| `/endorsement/<claim id>` | the finished piece |

This server renders these pages, so a link shows its own title and picture. nginx sends each view's route here:

```nginx
location ~ ^/(endorsement|testimonial|testimonial-nonprofit|letter)(/|$) { proxy_pass http://127.0.0.1:<PORT>; ... }
```

A letter is written on a letterhead here, or signed on a PDF the person who asked uploaded (`src/lib/letter`).
Its PDF is saved before the claim: the hash (`digestMultibase`) is on the evidence row and inside the claim's signature,
as `witness.evidence`, and `/api/claims/<id>/letter.pdf` returns that file byte for byte.
Files are read and written in a process of their own, with a limit on time and memory.

A letter signed by hand gets its page before its author signs it here (`/api/testimonial-requests/<token>/unsigned`).
The claim names the author and says inside its signature that they did not make it (`witness.unsignedBy`).
Others say how they know that the author signed it: a `VALIDATES` claim about the letter, shown as "As per" them.
When the author signs, the letter becomes theirs at the same address.

This server can also say something itself, read on a public page: `POST /internal/claims`, with the internal key
(`src/lib/internalOnly.ts`). `sourceURI` is that page. What it says about a letter's author shows under the letter.

Pictures need `ffmpeg`, and system fonts for scripts other than Latin (`fonts-noto-core`, `fonts-noto-cjk`).

## Private claims and nodes

A claim is private when its signer says so as they make it: `"exposure": "PRIVATE"` in `POST /api/claims`, or in the
answer to a request link. It stays private, and a public claim can't become private: it has gone out by then. What its
signer adds to a claim is as the claim is. Every route that can't keep the word refuses it (`heedExposure`), before it
saves anything.

- Everyone sees that it is there, greyed out, and the public nodes it connects. Nothing else about it.
  Those are the nodes that were public when it was signed: anyone can make a page of an address, and trying one
  must not show what a claim is about. A node that became public later has one grey mark, without a number.
  A held claim (`claim_holds`) marks no node, private or public.
- Its signer reads it in full: signed in, or with the key they signed with (`x-lt-request-key`).
- It is in no feed, count, score or picture, and never goes to Bluesky or the graph pipeline.
- Its files are kept in `LT_PRIVATE_FILES`. A video for it is uploaded with `exposure=PRIVATE` too.
- Its signer can say the same in public: `"replace": true` puts the public claim in its place. The database holds one of
  each, so without it the answer is 409, to that signer alone.

A node is private when its row says so: `UPDATE "Node" SET exposure = 'PRIVATE' WHERE id = ...`. It is greyed out in
the graph and wherever a claim names it.

- Its name and address are left out of the words of those claims, and searching their words doesn't find them.
- A letter to it or from it opens for who wrote it and who asked for it. Everyone else sees the words.
- A credential about it is gone from the lists, and its record on Bluesky is not linked from here.
- An account's node goes with the DID it signs with and the files it uploaded.
- A claim that it is the same as something else (`SAME_AS`, `HAS_ACCOUNT`) is read by its signer only, like a private one,
  and connects nothing.
- Looking up its address finds what an address nobody wrote finds. Whoever makes a public claim about it sees it greyed.

`src/lib/shown.ts` has the rules, and `src/lib/prisma.ts` puts them on the only database client, so every read is under
them. `src/lib/exposure.ts` decides who sees more. `npm run test:private` saves private claims in the dev database, asks
every GET route the app has for what is in them, tries the ways around it, and takes them away again. It runs the
graph pipeline too, from `../trust-claim-data-pipeline` or `LT_PIPELINE_DIR`.

**Going back to code without `src/lib/shown.ts`** (before 143c45a): that code shows private claims to everyone, in the
feed and by number, and private nodes with their name and address. First, with the server stopped:

1. `SELECT id FROM "Node" WHERE exposure <> 'PUBLIC'`. If there are any, don't go back that far: the old code can't hide
   them, or the claims that name them.
2. Take the private claims and the rows of their files out, in `psql`, and keep the two files where only you can read them:

   ```sql
   \copy (SELECT * FROM "Claim" WHERE exposure <> 'PUBLIC') TO 'private-claims.csv' CSV HEADER
   \copy (SELECT * FROM "Image" WHERE url LIKE 'closed:%') TO 'private-files.csv' CSV HEADER
   DELETE FROM "Image" WHERE url LIKE 'closed:%';
   DELETE FROM "Claim" WHERE exposure <> 'PUBLIC';
   ```

3. Leave the column `exposure` and the folder `LT_PRIVATE_FILES` as they are. Back on this code,
   `\copy "Claim" FROM 'private-claims.csv' CSV HEADER`, and the same for `"Image"`, puts them back.

## Run the application locally

Running the application in docker is only important if you don't want to set up postgresql server in your pc. If you choose to not use docker in development, then set the postgresql db url and env variables in `.env` file. Check [Env variables](#env-variables). section.

Then running below command is sufficient.

```bash
npm run dev
```

To run with docker, firstly, have all the env variables in `.env` and `.env.dev` file in our project root. Check [Env variables](#env-variables) for help with env variables.

Then, build the project -

```bash
npx prisma generate # the first time
npm run build
```

You will need docker installed in your computer. For help with installation, ask in slack.

Build the docker containers and run it. Two options are available

### Option 1: Without the data pipeline - for viewing only

```bash
docker compose --profile prod up
```

### Option 2: With the data pipeline

```bash
cd ..
git clone git@github.com:Whats-Cookin/trust-claim-data-pipeline.git
cd trust_claim_backend

# Run in development mode
docker compose --profile dev up --watch
# Run in production mode
# docker compose --profile prod up
```

> [!TIP]
> Ask in Slack for the `claim.backup` file to populate the database.
>
> Add the file to the parent directory of the project, uncomment the `- ../claim.backup:/claim.backup`
> line in `docker-compose.yml` and rebuild the image `docker compose build`.
>
> Jump in the postgres container with `docker exec -it postgres bash` and run `pg_restore -x --no-owner -U postgres -d claim claim.backup` to populate the database.

Once the docker containers are running, install the packages and run the migration

```bash
npm i
npm run migrate:dev
```

Then, while developing, run

```bash
npm run dev:watch
```

To stop and delete the containers

```bash
docker compose down
```

## JWT Token secrets

For one way hashing and comparing, jwt needs 2 environment variables. Check [Env variables](#env-variables) section for the required variables.

## Database

Database is handled with the help of prisma orm.

#### Apply migration

**_ NOTE NOTE NOTE : the migrations in prod server are currently NOT working automatically 8/1/2024 _**
**_ the migration in the prisma/migrations folder was applied manually _**

If migration is not for docker container then run

```bash
npx prisma migrate dev
```

For docker container

```bash
npx dotenv -e .env.dev -- npx prisma migrate dev --name {name of the migration}
```

#### Database Indexes

To match production optimizations, run these commands in your local PostgreSQL database:

Enable `pg_trgm` Extension (Required for GIN Indexes):

Run thos command in your local PostgreSQL database:

```sql
CREATE EXTENSION IF NOT EXISTS pg_trgm;
```

Create GIN Indexes on Node Table:
For name column:

```sql
CREATE INDEX idx_name ON "Node" USING GIN (name gin_trgm_ops);
```

For nodeUri column:

```sql
CREATE INDEX idx_nodeUri ON "Node" USING GIN ("nodeUri" gin_trgm_ops);
```

For descrip column:

```sql
CREATE INDEX idx_descrip ON "Node" USING GIN ("descrip" gin_trgm_ops);
```

These steps ensure your local DB mirrors production's text search optimizations.

#### To check the database, use the goodness of prisma studio

If not using docker containers

```bash
npx prisma studio
```

If using docker containers

```bash
npm run prisma:studio
```

After running this command prisma studio opens in port 5555.

#### Integrated seeding with Prisma Migrate:

Database seeding happens in two ways with Prisma: manually with prisma db seed and automatically in prisma migrate dev.

Run

```bash
npx prisma db seed
```

or

```bash
npm i
prisma migrate dev
```

When you want to use prisma migrate dev without seeding, you can pass the --skip-seed flag.

## Env variables

Create a `.env` file in project root. If running with docker an additional `.env.dev` file is needed. Refer to below example for env variables:

```bash
PORT=9000
DATABASE_URL="postgresql://postgres:postgres@postgres:5432/claim"

ACCESS_SECRET='...'
REFRESH_SECRET='...'

# Video storage (S3-compatible, e.g. DigitalOcean Spaces)
LT_STORAGE_ENDPOINT='https://sfo3.digitaloceanspaces.com'
LT_STORAGE_KEY='...'
LT_STORAGE_SECRET='...'
LT_STORAGE_BUCKET='linkedtrust-dev'
LT_STORAGE_REGION='sfo3'
LT_STORAGE_CDN_URL='https://linkedtrust-dev.sfo3.cdn.digitaloceanspaces.com'
# Storage to read video stills from but never write to, comma separated (a copy of the data keeps its old addresses)
LT_MEDIA_READ_URLS=''

# A folder for the files of private claims, outside everything a web server reads. Back it up: they are nowhere else.
LT_PRIVATE_FILES='/var/lib/linkedtrust/private-files'

# LinkedTrust's seal inside signed PDFs (docs/document-signing.md): the key (PEM, PKCS#8) and the certificates
# (PEM, the seal's first, then the root). Unset: POST /api/documents/signatures answers 503.
LT_SEAL_KEY=''
LT_SEAL_CERT=''
# RFC 3161 timestamp authority for the seal. Default https://freetsa.org/tsr
LT_SEAL_TSA=''

# Request views (src/views): the saved claim shown as the example on each ask page. Unset: no example.
ENDORSEMENT_EXAMPLE_CLAIM=''
LETTER_EXAMPLE_CLAIM=''
TESTIMONIAL_EXAMPLE_CLAIM=''
TESTIMONIAL_NONPROFIT_EXAMPLE_CLAIM=''

# Trust score needed to post (default 20). Accounts from id LT_TRUST_NEW_FROM on need LT_TRUST_WRITE_MIN_NEW
# (default 25): more than a verified email. Unset: one limit for everyone.
LT_TRUST_WRITE_MIN='20'
LT_TRUST_NEW_FROM=''
LT_TRUST_WRITE_MIN_NEW='25'

# Accounts that may not sign in or post, by id: '283,290'
LT_BLOCKED_USERS=''

# Mail account for the code a signer can have sent to their address. Unset EMAIL_HOST or DEFAULT_FROM_EMAIL: not offered.
EMAIL_HOST=''
EMAIL_PORT='587'
EMAIL_HOST_USER=''
EMAIL_HOST_PASSWORD=''
EMAIL_USE_TLS='1'   # 0 only for a local mail catcher
EMAIL_USE_SSL='0'   # 1 for port 465
DEFAULT_FROM_EMAIL=''

DATA_PIPELINE_MS='http://trust-claim-data-pipeline:5000'
```

In `.env.dev`, change `DATABASE_URL` like below, everything else can be exactly like `.env`.

```bash
DATABASE_URL="postgresql://postgres:postgres@localhost:5432/claim"
```

Value for `ACCESS_SECRET` and `REFRESH_SECRET` can be anything.

<a name="Review"></a>


## To review the server files


## Prod Troubleshooting (VM 508)

```bash
pm2 status index
pm2 logs trust_claim_backend
```

If PM2 process is down:
```bash
pm2 start build/index.js --name trust_claim_backend --cwd /data/trust_claim_backend
pm2 save
```

Database migrations on live: see [Production](#production-vm-508--livelinkedtrustus).

## add database into your docker

get docker id

```bash
docker ps
```

copy db into your docker

```bash
docker cp <path>/trustclaims.sql <id>:/tmp/dump_file
```

restore the db file

```bash
docker exec -it <id> psql -U postgres -d claim -f /tmp/dump_file
```

Alternate instructions

Run

`docker run -d -p 5432:5432 -e POSTGRES_PASSWORD=postgres --name postgres-db postgres`

ensure you have a .env file

```
PORT=9000
DATABASE_URL="postgresql://postgres:postgres@localhost:5432/claim"
ACCESS_SECRET=**add_your_secret_keys_here**
REFRESH_SECRET=**add_your_secret_keys_here**
```

then run

`npm run dev`

OR

`npm run inspect`. to be able to connect with remote debugger

OR

run from within an IDE such as webstorm with simple configuration such as

<img width="852" alt="image" src="https://user-images.githubusercontent.com/798887/232255771-e3cf52db-ece2-48b0-b67f-cd8edec39776.png">

---

you may also have to copy .env to .env.dev

and run

`npm run migrate:dev`

to set up the initial database

## Multiple OAuth Apps Support

The backend supports multiple OAuth applications via the auth_apps table - see `prisma/protected/app_snippets.sql` for credential management.

### OAuth Configuration for Multiple Frontends

The backend can accept OAuth tokens from multiple client applications (e.g., Certify, Talent, etc.) using two approaches:

#### Option 1: Shared OAuth Credentials (Simple)
All frontends use the **same Google/LinkedIn OAuth Client ID**:

```bash
# Backend .env
GOOGLE_CLIENT_ID=shared-client-id
GOOGLE_CLIENT_SECRET=shared-secret
```

All frontends must use these same credentials.

#### Option 2: Multiple Client IDs (Advanced)
Backend can accept tokens from multiple OAuth apps:

```bash
# Backend .env
GOOGLE_CLIENT_ID=primary-client-id
GOOGLE_CLIENT_SECRET=primary-secret
ALLOWED_CLIENT_ID_2=secondary-client-id  # For additional frontend apps
```

The backend's `authApi.ts` validates tokens against both client IDs (see line 45).

**TODO for Future**: Build an admin interface to manage OAuth client IDs dynamically via the `auth_apps` table, allowing registration of new frontend applications without environment variable changes.
