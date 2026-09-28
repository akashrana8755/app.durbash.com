# Loan application production launch

A Git push is a source checkpoint. Deployment, provider activation and starting
customer campaigns are separate actions. This runbook prepares a reviewable
release; do not run production changes until the owner approves deployment.

## Release gates

1. Capture the complete source in Git and record the release commit/image tags.
   Build and test that commit with schema 62. Keep old images and configuration.
2. Pass the deployment offline preflight and `docker compose config --quiet`.
   Configure production staff identity, distinct service principals, stable
   provider encryption keys, and writable private storage with mode 0700.
3. Create an encrypted database/private-file/configuration backup and verify a
   restore into a separate database/directory. Preserve the recovery key outside
   the VPS. Copy completed encrypted backups off-server and verify retrieval.
4. Configure monitoring and an alert destination, then deliberately exercise a
   safe failing probe and confirm the alert reaches the operator. A local log or
   unconfigured hook does not satisfy delivery verification.
5. After deployment approval, update API, web, ingress and outstanding migrations
   together. Run the current deployment preflight against the running stack.
6. Complete production Auth0 and provider acceptance below. Run launch-mode
   preflight (`--require-live`) before admitting real customer campaigns.

## Production configuration still needs operator input

The application cannot provision a Meta account or production Auth0 tenant from
placeholder values. Use the separate production Auth0 web application and exact
`https://app.durbash.com/api/v1/loan-auth/callback`. Verify MFA, email verification,
recovery and invitation policy. Enter real Meta/OpenAI credentials in the Owner
settings UI after staff sign-in is accepted. Secrets must not go into this file,
Git, chat, screenshots or test evidence.

The previously disclosed OpenAI key must be revoked at the provider if that has
not already happened. Saving a different key in Durbash does not revoke it.
Use a fresh production key, test conversation and OCR access, and establish
usage alerts. Revocation and billing settings require verification in the
provider account; a code test cannot prove they were completed.

No off-server backup or alert destination was available when this release was
prepared. Configure those destinations before a real-customer launch. The backup
and monitoring integrations must report missing setup instead of pretending
that data was copied or an alert was delivered. Keep Meta live sending disabled
until these launch gates and the real messaging rehearsal pass.

## Acceptance evidence

Record pass/fail, time and release commit, without customer content or secrets.
Use fictional records and consenting recipients under a new live-test campaign.

| Area          | Required evidence                                                                                                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deployment    | API JSON readiness, schema 62, correct release tags, new public routes; no HTML 404; main website/mail login unchanged                                                                      |
| Staff         | Owner signs in; invites Manager/two Advisors; assignment isolation, direct document/API denial, MFA, logout and suspension work; shared token rejected                                      |
| AI            | Saved production model settings pass a synthetic test; one bounded response and OCR extraction succeed; provider quota/usage controls checked                                               |
| Meta          | Credentials validated, HTTPS webhook verified/subscribed, approved templates imported; real inbound, reply and delivered/read receipts                                                      |
| Documents     | PDF/image attaches to correct lead; OCR is reviewable; 10 MiB Library upload through ingress; downloads authorized; files survive restart                                                   |
| Context/tools | Correct active campaign agent/CRM/last messages/summary/RAG used; CRM/funnel/summary tools persist; continuation occurs only when required                                                  |
| Follow-ups    | Each stage delay works; reply/stage change/closed lead/opt-out/handover suppress stale jobs; no duplicate sends after restart                                                               |
| Handover      | Advisor-ready stage appears in Daily work; human takeover pauses automation; assigned advisor reply and explicit resumption work                                                            |
| Reliability   | Duplicate webhooks deduplicate; queued messages survive adding another campaign; genuine deactivation/reactivation rejects stale events; uncertain sends are reconciled without blind retry |
| Recovery      | Database + private files + matching encryption keys restored into separate targets; role/catalog audit and representative file decryption/access pass                                       |
| Operations    | Disk/backup age/stalled queues/provider failures detected; alert delivery tested; encrypted backup retrieved from independent storage                                                       |

Approval to deploy does not itself approve a customer campaign launch. Start the
initial pilot only after the recorded real-provider and recovery checks pass.
