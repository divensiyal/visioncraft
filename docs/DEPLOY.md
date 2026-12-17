# Deploying VisionCraft for free

```
Browser ──> Vercel (React app)
               │  VITE_API_URL
               v
            Render (FastAPI, 512 MB, no torch) ──> Supabase Postgres  (projects, labels, jobs)
               │                                └> Supabase Storage   (images, models)
               v
            Modal (CPU or GPU, scale-to-zero) ── reads/writes storage through presigned URLs only
```

Total time: about 25 minutes. Every secret goes **straight into the dashboard that needs it**.
Nothing has to be pasted anywhere else.

Keep a scratch note open while you go: steps 1 and 2 produce values that step 4 needs.

## 1. Supabase: database and file storage

1. Create a free account at supabase.com and a **New project**. Pick region **Mumbai
   (ap-south-1)** and a database password made of only letters and numbers (special
   characters would need URL-encoding in the connection string). Note the password.
2. **Database URL**: click **Connect** at the top of the project, choose **Session pooler**, and
   copy the URI. Replace `[YOUR-PASSWORD]` with your password. Use the session pooler because
   the direct connection is IPv6-only, which Render can't reach.
   Note it as `VC_DATABASE_URL`.
3. **Bucket**: open **Storage**, create a bucket named `visioncraft`, and leave it **private**.
4. **S3 keys**: open the Storage **S3** settings page. Make sure the S3 connection is enabled, then note:
   - the **Endpoint** as `VC_S3_ENDPOINT_URL` (looks like `https://<ref>.storage.supabase.co/storage/v1/s3`)
   - the **Region** as `VC_S3_REGION` (e.g. `ap-south-1`)
   - create an **access key**, then note its id as `VC_S3_ACCESS_KEY_ID` and its secret as
     `VC_S3_SECRET_ACCESS_KEY`. The secret is shown only once.

## 2. Modal: serverless compute

1. Sign up at modal.com with GitHub. The Starter plan includes monthly free credits.
2. On **Settings → Usage & Billing** (modal.com/settings/usage), set the **spend limit** to **$0**.
   The spend limit caps what you pay *after* free credits, so with $0 Modal stops any work that
   would cost real money and only the free monthly credits are used. (The separate *workspace
   budget* caps total usage including credits.) Without a payment method on the account Modal
   cannot charge you at all; work simply stops when the month's credits run out.
3. Create an **API token** in settings. Note the token id as `MODAL_TOKEN_ID` and the secret as
   `MODAL_TOKEN_SECRET`.
4. In GitHub, open the repo's **Settings → Secrets and variables → Actions** and add two
   repository secrets with exactly those names and values.
5. Open the **Actions** tab, select **Deploy GPU worker (Modal)** and click **Run workflow**. The first
   deploy builds the image and takes a few minutes. When it's green, the `visioncraft-worker`
   app appears in your Modal dashboard.

**CPU or GPU?** By default the worker runs on Modal CPU containers, which works on any account.
Labeling is spread over up to 4 containers, and a quick training run takes roughly 10–20 minutes.
Modal only allows GPU functions once a payment method is on the account. To switch to a GPU
(training then takes a few minutes):

- add a card in Modal (keep the $0 spend limit so only free credits are used)
- in GitHub, add a repository **variable** (not a secret) `VC_MODAL_GPU` = `T4`, and re-run the workflow
- in Render, add the environment variable `VC_MODAL_GPU` = `T4` so the app shows the right hardware

## 3. Render: the API

1. In Render, choose **New → Blueprint** and connect the `visioncraft` repository. Render reads
   [`render.yaml`](../render.yaml) and creates the `visioncraft-api` web service (free plan, Singapore).
2. It asks for the values marked `sync: false`. Fill in, from your note:
   - `VC_DATABASE_URL`
   - `VC_S3_BUCKET` = `visioncraft`
   - `VC_S3_ENDPOINT_URL`, `VC_S3_REGION`, `VC_S3_ACCESS_KEY_ID`, `VC_S3_SECRET_ACCESS_KEY`
   - `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET`
3. Apply, and wait for the first deploy (about 5 minutes).
4. Open `https://<your-service>.onrender.com/api/info`. It should show
   `"worker": {"name": "modal", ...}` and `"storage": "s3"`. Note the base URL.

## 4. Vercel: the web app

1. In Vercel: **Add New → Project**, then import the `visioncraft` repository.
2. Set **Root Directory** to `frontend`. The framework (Vite) is detected automatically.
3. Add the environment variable `VITE_API_URL` = your Render base URL (no trailing slash).
4. Deploy, then open the Vercel URL.

From now on, every push to `main` redeploys automatically: the app on Vercel, the API on Render,
and the GPU worker on Modal (only when the worker code changes).

## Free-tier behaviour to know about

| What | Why | Effect |
|---|---|---|
| First request after idle is slow | Render's free instance sleeps after ~15 min without traffic | The app shows "Waking up the server" for up to a minute |
| First auto-label run is slow | Modal downloads model weights (~300 MB) once into a cached volume | Later runs start in seconds |
| Keep the tab open while training | The API instance orchestrates the GPU job and must stay awake | Polling from the open page keeps it awake |
| Supabase pauses inactive projects | Free projects pause after a week without activity | Unpause from the Supabase dashboard |

## Troubleshooting

- **`/api/info` shows a worker error**: one of the Modal values is missing on Render, or the Modal
  app isn't deployed yet (step 2.5).
- **Auto-labeling fails with `Function not found`**: the GitHub Action hasn't run successfully;
  check its log in the Actions tab.
- **The Action fails with `Please add a payment method to use T4 GPU functions`**: `VC_MODAL_GPU` is
  set but the Modal account has no card. Remove the variable to use CPU, or add a card.
- **Database connection errors**: make sure you used the **Session pooler** URI (host ends in
  `pooler.supabase.com`, port `5432`) and replaced the password placeholder.
- **`SignatureDoesNotMatch` from storage**: `VC_S3_REGION` must be the project's real region
  (e.g. `ap-south-1`), and `VC_S3_ENDPOINT_URL` must be the S3 endpoint, not the project URL.

## Getting found on Google

The site ships with a page title and description, a share image (`frontend/public/og.png`),
`robots.txt` (detector pages under `/p/` stay out of search, since they belong to one browser's
workspace) and a `sitemap.xml`. To get the home page indexed:

1. Open [Google Search Console](https://search.google.com/search-console) and add a **URL prefix**
   property for your site, e.g. `https://visioncraft-bay.vercel.app/`.
2. Choose the **HTML tag** verification method and copy the `content="..."` value. Add
   `<meta name="google-site-verification" content="THAT_VALUE" />` to `frontend/index.html`, push,
   wait for Vercel to deploy, then click **Verify**.
3. Under **Sitemaps**, submit `sitemap.xml`. Under **URL inspection**, inspect the home page and
   click **Request indexing**.

Indexing usually takes a few days. If you move to your own domain, update the address in
`frontend/index.html` (canonical and `og:` tags), `frontend/public/robots.txt` and
`frontend/public/sitemap.xml`.

