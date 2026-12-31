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
cd cloud/terraform &&
terraform plan -out=tfplan
```

Read the plan: only the api Lambda env should change. Then:

```bash
terraform apply tfplan &&
cd ../..
```

**b. Push the reconciled code:**

```bash
AWS_PROFILE=ecofleet ./scripts/deploy-lambda.sh
```

That deploys all three. For one, add its name: `ingest`, `api` or `fault`.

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
```

Only if the API URL differs: `vercel env add VITE_API_URL production`.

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
- **Keep-awake call**, a day or so after the first apply that adds it: in the
  CloudWatch console, under **Metrics > AWS/Events**, by rule name, the rule
  `ecofleet-prod-api-keep-awake` has `Invocations` of about one a day and no
  `FailedInvocations` (that metric only appears after a failure).

---

## 4. Rollout: fleet access

Who sees what is in `CONTRACT.md` section 5. The order is **Terraform, then the
three Lambdas, then the dashboard**: the API needs the new tables and IAM before
its code is deployed.

Until a fleet exists and units are assigned to it, only admins see units and get
alert emails. Create no accounts until Step 6.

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

**Step 2. Terraform.** Run it, and Step 3, from an up-to-date `main` with this
change merged, in the checkout that holds `terraform.tfvars` (git-ignored, so a
fresh clone doesn't have it). Both steps use the same commit.

```bash
git switch main &&
git pull --ff-only &&
git rev-parse --short HEAD
```

```bash
cd cloud/terraform &&
terraform plan -out=tfplan
```

Read the plan. Expect only: the new `fleets` and `units` tables, IAM, Lambda env vars, API
routes, point-in-time recovery and deletion protection on existing tables, the
daily keep-awake call (an EventBridge rule, its target and a Lambda permission),
and in-place changes to the Cognito user pool and client. If `alert_from` is set,
the pool change includes `email_configuration`: do the checks in
[section 5](#5-account-emails-through-ses) before applying.

> **Stop if the plan replaces or destroys anything, or changes anything not
> listed above**, above all the InfluxDB server, a table, the user pool or the
> app client. Replacing the pool or the client breaks every login.

Only when the plan is as expected, apply it:

```bash
terraform apply tfplan &&
cd ../..
```

If the plan changed `email_configuration`, do the after-apply checks in
[section 5](#5-account-emails-through-ses) now. A day or so later, check the
keep-awake call (section 3).

**Step 3. Lambdas.** Note each `CodeSha256`, deploy all three, and check that
each one changed.

```bash
shas() { for f in api ingest fault-handler; do
  echo "$f $(aws lambda get-function-configuration --function-name ecofleet-prod-$f \
    --query CodeSha256 --output text)"; done; }
shas
```

```bash
./scripts/deploy-lambda.sh &&
shas
```

If an admin sees no units afterwards, sign out and in again.

**Step 4. Dashboard**, with its fleet access changes merged. While PR #126 is
open, deploy `main` merged with its branch `fix/heater-refusal-final`:
production already has its screens. The merge is local; don't push it. If the
merge stops on a conflict, nothing is deployed.

```bash
git fetch origin &&
git switch --detach origin/main &&
git merge --no-edit origin/fix/heater-refusal-final &&
cd cloud/frontend &&
npm ci &&
vercel --prod &&
cd ../..
```

Once #126 is merged, use this instead:

```bash
git fetch origin &&
git switch --detach origin/main &&
cd cloud/frontend &&
npm ci &&
vercel --prod &&
cd ../..
```

**Step 5. Create the first fleet** and assign TRUCK-001 and the bench units to
it (Unit settings, as an admin), except one bench unit. Leave that one
unassigned until the role tests are done, so there is a real unit outside the
fleet to test. The `eu` test needs two units in the fleet; if there is only one,
add a second by typed name and unassign it after the tests.

**Step 6. Test each non-admin role.** Create one test login each for `fm`,
`maint` and `eu`, giving `eu` some but not all of the fleet's units. Sign in on
the live site with each and check what it can see and change. Then call the API
directly for the unassigned bench unit and, as `eu`, also for a unit in the
fleet that isn't assigned to them. Each answer must be
`404 {"error":"Unit not found"}`:

```bash
API=https://tphro82ot9.execute-api.us-east-1.amazonaws.com &&
TOKEN=$(curl -s "$API/auth/login" -H 'Content-Type: application/json' \
  -d '{"email":"<test login>","password":"<password>"}' | jq -r .token) &&
curl -i "$API/fleet/units/<unit>/latest" -H "Authorization: Bearer $TOKEN"
```

Delete the test logins, then assign the last bench unit.

**Step 7. Only then create customer accounts.**

### Rollback

Do these in order, from the repository root, for the API and the alert Lambdas
(`ingest`, `fault`) alike.

> Until you have rolled forward, don't create or re-enable accounts, or change
> roles.
>
> Never apply Terraform from an older commit. The new tables and settings stay.

```bash
export AWS_PROFILE=ecofleet AWS_REGION=us-east-1 &&
POOL_ID=$(aws cognito-idp list-user-pools --max-results 60 \
  --query "UserPools[?Name=='ecofleet-prod-user-pool'].Id" --output text)
```

**a. Disable every non-admin account.** First build the list. It stops without
one if either lookup fails or no admin is found.

```bash
rm -f ~/non-admins.txt
ADMINS=$(aws dynamodb scan --table-name ecofleet-prod-users \
  --filter-expression '#r = :admin' --expression-attribute-names '{"#r":"role"}' \
  --expression-attribute-values '{":admin":{"S":"admin"}}' \
  --query 'Items[].email.S' --output text) &&
ADMINS=$(printf '%s\n' "$ADMINS" | tr '\t' '\n' | grep @) &&
USERS=$(aws cognito-idp list-users --user-pool-id "$POOL_ID" \
  --query 'Users[].Attributes[?Name==`email`].Value' --output text) &&
USERS=$(printf '%s\n' "$USERS" | tr '\t' '\n' | grep @) &&
{ printf '%s\n' "$USERS" | grep -vxF "$ADMINS" > ~/non-admins.txt || [ $? -eq 1 ]; } &&
cat ~/non-admins.txt ||
echo "STOP: the list was not built"
```

Read the list: no admin may be on it. Then:

```bash
while read -r email; do
  aws cognito-idp admin-disable-user --user-pool-id "$POOL_ID" --username "$email"
done < ~/non-admins.txt
```

**b. Wait an hour**, so that tokens already issued expire.

**c. Turn off alert emails on every non-admin record.**

```bash
aws dynamodb scan --table-name ecofleet-prod-users \
  --filter-expression 'NOT #r = :admin' --expression-attribute-names '{"#r":"role"}' \
  --expression-attribute-values '{":admin":{"S":"admin"}}' \
  --query 'Items[].email.S' --output text | tr '\t' '\n' | grep @ |
while read -r email; do
  aws dynamodb update-item --table-name ecofleet-prod-users \
    --key "{\"email\":{\"S\":\"$email\"}}" \
    --update-expression 'SET email_alerts = :off' \
    --expression-attribute-values '{":off":{"BOOL":false}}'
done
```

**d. Deploy the older code.** Just before deploying, rebuild the disable list
with the first block in **a** and check it again. If it has a name that wasn't
there before, run the disable block again, wait another hour and repeat step c.

The commit to deploy is the one that was live before this rollout, normally
`main` just before this change was merged. Put it in the first line:

```bash
OLD_COMMIT=paste-the-commit-here
git worktree add --detach ../rollback "$OLD_COMMIT" &&
../rollback/scripts/deploy-lambda.sh &&
git worktree remove --force ../rollback
```

If the deploy stops partway, run `../rollback/scripts/deploy-lambda.sh` again
until all three are done, then remove the worktree with the last line.

The dashboard goes back as well: in the Vercel project, use **Instant Rollback**
and pick the deployment that was live before this rollout.

**To roll forward again**, repeat Steps 3 and 4. After an Instant Rollback,
Vercel stops putting new deployments live by itself, so promote the new one with
the URL that `vercel --prod` printed:

```bash
vercel promote <deployment-url>
```

Check that the live site serves the new dashboard. Only then re-enable the
accounts. Take out of the list any account that was disabled before the
rollback. People turn their email alerts back on themselves.

```bash
while read -r email; do
  aws cognito-idp admin-enable-user --user-pool-id "$POOL_ID" --username "$email"
done < ~/non-admins.txt
```

---

## 5. Account emails through SES

When `alert_from` is set in `terraform.tfvars`, the next `terraform apply` also
moves Cognito's emails (password reset codes) to SES, from that address.

**Before that apply**, check that SES can send to anyone. Both must print `true`;
use your `alert_domain` if you changed it:

```bash
export AWS_PROFILE=ecofleet AWS_REGION=us-east-1
aws sesv2 get-account --query ProductionAccessEnabled --output json
aws sesv2 get-email-identity --email-identity goecofleet.com \
  --query VerifiedForSendingStatus --output json
```

> If the first is `false`, the account is in the SES sandbox: it only sends to
> verified addresses, at most 200 emails a day, so people would get no reset
> codes. Request production access and wait for it before applying.

If the second is `false`, the domain isn't verified. Publish the CNAME records
that `terraform output ses_dkim_records` lists (run it in `cloud/terraform`) in
the domain's DNS, then check again.

To carry on without waiting for either, set `alert_from` to empty, plan again and
apply that, and skip the rest of this section. Account emails then come from
Cognito's built-in sender. Alerts go to the SNS topic, so only `alert_email` gets
them: people who turned on **Email alerts** get none until `alert_from` is set.

The plan must show the user pool as **updated in place**. The first time, Cognito
creates a service-linked role to send with, so whoever applies needs
`iam:CreateServiceLinkedRole`.

**After the apply**, this must show `DEVELOPER` and your sender:

```bash
POOL_ID=$(aws cognito-idp list-user-pools --max-results 60 \
  --query "UserPools[?Name=='ecofleet-prod-user-pool'].Id" --output text) &&
aws cognito-idp describe-user-pool --user-pool-id "$POOL_ID" \
  --query UserPool.EmailConfiguration
```

Then use **Forgot password?** on the sign-in page with your own account and check
that the code arrives.

**To go back**, set `alert_from` to empty, then plan and apply. The plan must show
the user pool updated in place, with `email_sending_account` going from
`DEVELOPER` to `COGNITO_DEFAULT`. The same apply returns alerts to the SNS topic.
Then run the `describe-user-pool` check again: it must show `COGNITO_DEFAULT`.

Only if it still shows `DEVELOPER`, change it by hand: open the pool in the
Cognito console, go to **Authentication methods**, edit **Email configuration** and
choose **Send email with Amazon Cognito**. Don't use
`aws cognito-idp update-user-pool` for this: it resets every setting you leave out.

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
