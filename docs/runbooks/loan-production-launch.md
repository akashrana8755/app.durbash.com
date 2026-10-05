# Loan application production launch

A Git push is a source checkpoint. Deployment, provider activation and starting
customer campaigns are separate actions. This runbook prepares a reviewable
release; do not run production changes until the owner approves deployment.

Schema-67 message diagnostics and the optional private collector/scrape stack
have a separate [observability runbook](loan-observability.md). Its prepared
overlay and private Alertmanager email route require explicit activation
and delivery evidence; existing host-monitor SMTP acceptance does not establish
those additions as deployed.

## Release gates

1. Capture the complete source in Git and record the release commit/image tags.
   Build and test that commit with schema 67. Keep old images and configuration.
2. Pass the deployment offline preflight and `docker compose config --quiet`.
   Configure production staff identity, distinct service principals, stable
   provider encryption keys, and writable private storage with mode 0700.
3. Use the selected hosting-provider backup service with
   `DURBASH_BACKUP_MODE=provider_managed`; the owner reports daily backups and has
   declined an additional backup destination. Record coverage, retention and
   isolated recovery evidence for the database, private files and matching
   configuration/wrapping keys. The helpers always report this external service
   as unverified; retain operator acceptance evidence separately. No local age
   key or offsite hook is required by this mode. The existing application-managed
   procedure remains available in `application` mode.
4. Configure monitoring and an alert destination, then deliberately exercise a
   safe failing probe and confirm the alert reaches the operator. A local log or
   unconfigured hook does not satisfy delivery verification.
5. After deployment approval, update API, messaging/document workers, web, ingress and outstanding migrations
   together. Run the current deployment preflight against the running stack.
6. Complete production Auth0 and provider acceptance below. Meta verification is
   deferred and may follow application deployment; keep Cloud transport, live
   Cloud sending disabled while it is pending. Authenticated hosted Whap can
   enable responses for explicitly enrolled fictional campaigns; follow
   [the simulator runbook](loan-hosted-whap.md). Run launch-mode
   preflight (`--require-live`) before admitting real customer campaigns.

## Production configuration still needs operator input

Auth0 integration already exists. Register production callback/logout/origin URLs
for the chosen Auth0 application, including the exact
`https://app.durbash.com/api/v1/loan-auth/callback`. These production URLs and
Owner sign-in were accepted in the
[initial deployment](../../deploy/contabo/releases/20260928-production-deployed.md);
preserve the existing local URLs and production settings. A separate production application is recommended for
isolation, but a new tenant or account is not required for functionality.
Verify MFA, email verification,
recovery and invitation policy. Enter real Meta/OpenAI credentials in the Owner
settings UI after staff sign-in is accepted. Secrets must not go into this file,
Git, chat, screenshots or test evidence.

The previously disclosed OpenAI key must be revoked at the provider if that has
not already happened. Saving a different key in Durbash does not revoke it.
Use a fresh production key, test conversation and OCR access, and establish
usage alerts. Revocation and billing settings require verification in the
provider account; a code test cannot prove they were completed.

The selected backup policy uses the hosting provider's existing daily backups,
as reported by the owner; provider coverage and restoration have not yet been
verified. No new backup destination is requested. The selected SMTP sender and
alert recipient are both `alert@durbash.com`; protected hook installation and a
production-host delivery test were completed during the initial deployment. A local SMTP authentication and
single TEST delivery succeeded on 2026-09-28; the exact message was verified in
the recipient inbox using read-only IMAP. Both protocols verified TLS certificates.
The production monitor is installed and enabled; the deployment record contains
the host verification. Independent UptimeRobot monitor 804173821 is active as of
5 October 2026 with an initial UP, a five-minute readiness keyword check and free
email alerts to `akashrana8755@gmail.com`. Its built-in test submission was
accepted; inbox delivery and incident/recovery behavior were not verified. See
the [external uptime record](../../deploy/contabo/releases/20261005-external-uptime.md).
Keep Meta live sending disabled until the launch gates
and real messaging rehearsal pass. Application deployment and hosted simulator
testing do not authorize real customer campaigns.

## Acceptance evidence

Record pass/fail, time and release commit, without customer content or secrets.
Use fictional records and consenting recipients under a new live-test campaign.

| Area          | Required evidence                                                                                                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deployment    | API/worker JSON readiness, schema 67, correct release tags, bounded Messaging routes; no HTML 404; main website/mail login unchanged                                                        |
| Staff         | Owner signs in; invites Manager/two Advisors; assignment isolation, direct document/API denial, MFA, logout and suspension work; shared token rejected                                      |
| AI            | Saved production model settings pass a synthetic test; one bounded response and OCR extraction succeed; provider quota/usage controls checked                                               |
| Meta          | Credentials validated, HTTPS webhook verified/subscribed, approved templates imported; real inbound, reply and delivered/read receipts                                                      |
| Documents     | PDF/image attaches to correct lead; OCR is reviewable; 10 MiB Library upload through ingress; downloads authorized; files survive restart                                                   |
| Context/tools | Correct active campaign agent/CRM/last messages/summary/RAG used; CRM/funnel/summary tools persist; continuation occurs only when required                                                  |
| Follow-ups    | Each stage delay works; reply/stage change/closed lead/opt-out/handover suppress stale jobs; no duplicate sends after restart                                                               |
| Handover      | Advisor-ready stage appears in Daily work; human takeover pauses automation; assigned advisor reply and explicit resumption work                                                            |
| Reliability   | Duplicate webhooks deduplicate; queued messages survive adding another campaign; genuine deactivation/reactivation rejects stale events; uncertain sends are reconciled without blind retry |
| Recovery      | Database + private files + matching encryption keys restored into separate targets; role/catalog audit and representative file decryption/access pass                                       |
| Operations    | Disk/stalled queues/provider failures detected; alert delivery to alert@durbash.com tested; hosting-provider backup coverage/retention and isolated restore verified                        |

Approval to deploy does not itself approve a customer campaign launch. Start the
initial pilot only after the recorded real-provider and recovery checks pass.
