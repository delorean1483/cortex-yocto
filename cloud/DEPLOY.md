# EcoFleet Dashboard — Deploy

Two deployables: the **backend Lambdas** (AWS) and the **web app** (Vercel).
Both need your credentials, so these are run by you, not CI.

Prereqs: `aws` CLI (profile `ecofleet`), `terraform`, `jq`, `zip`, Node ≥ 18,
and the `vercel` CLI (`npm i -g vercel`).

Releasing fleet access for the first time? Follow [section 4](#4-rollout-fleet-access):
its order matters.

---

## 1. Backend — Lambdas + config

The three functions (`ingest`, `api`, `fault`) share the code in
`cloud/lambda/`. Terraform owns their infrastructure + env vars; the deploy
script pushes updated code.

**a. Apply the env-var change** (adds `DEMO_UNITS=on` to the api Lambda):

```bash
cd cloud/terraform
terraform plan      # review: only the api Lambda env should change
terraform apply
```

**b. Push the reconciled code:**

```bash
AWS_PROFILE=ecofleet ./scripts/deploy-lambda.sh        # all three
# or one at a time: ./scripts/deploy-lambda.sh ingest|api|fault
```

The script installs prod deps, zips (excluding `*.test.js`), and calls
`update-function-code` **once** with `wait function-updated` on both sides —
so the old spurious `ResourceConflictException` no longer occurs. It prints the
new `CodeSha256` per function; that's your confirmation.

**c. Verify** against the live device once it has published:

```bash
curl -s https://tphro82ot9.execute-api.us-east-1.amazonaws.com/fleet/units/APU-<serial>/latest \
  -H "Authorization: Bearer <token>" | jq .latest.heater_state
```

You should get the full contract (heater/sensor/climate fields), not the old
`dc_v`/`oil_psi` subset.

---

## 2. Frontend — Vercel

The app is linked to Vercel project `frontend`
(`prj_ikOUiWJImDPeb61ts075JGqeq07l`).

**a. Turn OFF the local dev mock** so production hits the real API. The mock is
enabled only by `VITE_MOCK=on` in the git-ignored `cloud/frontend/.env.local`;
that file never ships, so a clean Vercel build already uses the real API. Just
confirm the API base is set (defaults to the prod URL in `src/api/client.js`;
override with `VITE_API_URL` if needed):

```bash
cd cloud/frontend
# optional: vercel env add VITE_API_URL production   # if the API URL differs
```

**b. Deploy:**

```bash
vercel --prod
```

First production build compiles the full bundle (the `@tabler/icons-react`
barrel makes it a minute or two — normal). Open the deployment URL and sign in
with a Cognito user.

---

## 3. Post-deploy checks

- Signed in as an admin, the dashboard lists the real unit + three `(demo)`
  peers (if `DEMO_UNITS=on`). Other roles see only their fleet's real units.
- A unit's **Heater** / **Overview** tabs show live contract fields.
- **Remote control**: as admin/fleet-manager, heater on/off + APU start/stop +
  OTA prompt a confirm and write the device shadow; as end-user they're
  disabled. Demo units reject writes.
- **Reports** shows fleet totals (runtime, est. fuel saved, MTBF, faults).

---

## 4. Rollout: fleet access

Who sees what is in `CONTRACT.md` section 5. The order is **Terraform, then the
three Lambdas, then the dashboard**: the API needs the new tables and IAM before
its code is deployed.

Until a fleet exists and units are assigned to it, only admins see units and get
alert emails. Non-admin accounts can't be created from the old dashboard, which
has no fleet field.

```bash
export AWS_PROFILE=ecofleet AWS_REGION=us-east-1
POOL_ID=$(aws cognito-idp list-user-pools --max-results 60 \
  --query "UserPools[?Name=='ecofleet-prod-user-pool'].Id" --output text)
```

**Step 1. Check the existing accounts.** Every one needs `role: admin` in the
users table (under exactly the same email) and `email_verified: true` in
Cognito, or it will be locked out.

```bash
aws dynamodb scan --table-name ecofleet-prod-users \
  --query 'Items[].{email: email.S, role: role.S}' --output table
aws cognito-idp list-users --user-pool-id "$POOL_ID" \
  --query 'Users[].Attributes[?Name==`email` || Name==`email_verified`].Value' --output table
```

**Step 2. Terraform.**

```bash
cd cloud/terraform
terraform plan -out=tfplan
terraform apply tfplan      # only after reading the plan
cd ../..
```

Expect only: the new `fleets` and `units` tables, IAM, Lambda env vars, API
routes, point-in-time recovery and deletion protection on existing tables, and
in-place changes to the Cognito user pool and client.

> **Stop if the plan replaces or destroys anything**, above all the InfluxDB
> server, a table, the user pool or the app client. Replacing the pool or the
> client breaks every login.

**Step 3. Lambdas.** Note each `CodeSha256`, deploy all three, and check that
each one changed.

```bash
shas() { for f in api ingest fault-handler; do
  echo "$f $(aws lambda get-function-configuration --function-name ecofleet-prod-$f \
    --query CodeSha256 --output text)"; done; }
shas
./scripts/deploy-lambda.sh
shas
```

If an admin sees no units afterwards, sign out and in again.

**Step 4. Dashboard**, with its fleet access changes merged. While PR #126 is
open, deploy `main` merged with its branch `fix/heater-refusal-final`:
production already has its screens. The merge is local; don't push it.

```bash
git fetch origin
git switch --detach origin/main
git merge --no-edit origin/fix/heater-refusal-final   # skip once #126 is merged
cd cloud/frontend && npm ci && vercel --prod
```

**Step 5. Create the first fleet** and assign TRUCK-001 and any bench units to
it (Unit settings, as an admin).

**Step 6. Test each non-admin role.** Create one test login each for `fm`,
`maint` and `eu`. Sign in on the live site with each and check what it can see
and change. Then call the API directly for a unit outside its fleet; the answer
must be `404 {"error":"Unit not found"}`:

```bash
API=https://tphro82ot9.execute-api.us-east-1.amazonaws.com
TOKEN=$(curl -s "$API/auth/login" -H 'Content-Type: application/json' \
  -d '{"email":"<test login>","password":"<password>"}' | jq -r .token)
curl -i "$API/fleet/units/<unit outside the fleet>/latest" -H "Authorization: Bearer $TOKEN"
```

Delete the test logins.

**Step 7. Only then create customer accounts.**

### Rollback

> **Fleet limits live in the API code, so rolling the API back removes them.**
> First disable every non-admin account in Cognito, then wait an hour for
> tokens already issued to expire. Only then redeploy the older code.

```bash
aws cognito-idp admin-disable-user --user-pool-id "$POOL_ID" --username <email>
```

Alert emails are limited by the `ingest` and `fault` code in the same way.
Before rolling those back, set `email_alerts` to `false` on every non-admin
record in `ecofleet-prod-users`.

The new tables and settings can stay; don't destroy them to roll back.

---

## Notes / current limits

- **Setpoints & component-test actuation are read-only** — the on-device agent's
  shadow (`apply_desired`) only applies `heater{on,level}`, `apu_command`,
  `firmware_target`, `reboot`, `poll_interval_s`, `report_mode`. Wiring the
  others needs an agent change (out of scope for the dashboard).
- **Reports `operators` is empty from real data** — device telemetry carries no
  operator identity. Totals are real; operator activity would need a separate
  source.
- **Fuel-saved is a documented estimate** (`APU_SAVINGS_USD_PER_HR` in
  `cloud/lambda/api/reports-view.js`), not a metered value.
