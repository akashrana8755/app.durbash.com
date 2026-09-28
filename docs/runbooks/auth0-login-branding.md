# Durbash Auth0 login branding

Auth0 Universal Login branding was saved and published in tenant
`dev-t7rrharpt3k30hty` on 2026-09-27. These settings apply across the tenant,
including applications other than Durbash Staff.

## Published settings

| Setting                                                 | Value                                              |
| ------------------------------------------------------- | -------------------------------------------------- |
| Company logo                                            | `https://durbash.com/durbash-logo-transparent.png` |
| Primary / focus color                                   | `#ff4b1f`                                          |
| Page background                                         | `#f8f9fb`                                          |
| Widget background                                       | `#ffffff`                                          |
| Widget border                                           | `#ebe9e4`                                          |
| Heading, input, primary and secondary button label text | `#191918`                                          |
| Body text                                               | `#51545c`                                          |
| Link and focused component text                         | `#c7350d`                                          |
| Logo position / height                                  | Center / 60 px                                     |
| Button / input corner radius                            | 8 px                                               |
| Widget corner radius / border                           | 16 px / 1 px                                       |
| Widget shadow                                           | Enabled                                            |

The public logo is a transparent 1348 × 372 PNG and matches
`apps/harness/public/durbash-logo-transparent.png` byte for byte.

English prompt text:

| Prompt                                | Field         | Value                                                                  |
| ------------------------------------- | ------------- | ---------------------------------------------------------------------- |
| `login`, `login-id`, `login-password` | `pageTitle`   | `Sign in \| Durbash`                                                   |
| `login`, `login-id`, `login-password` | `logoAltText` | `Durbash`                                                              |
| `login`, `login-id`                   | `title`       | `Sign in to Durbash`                                                   |
| `login`, `login-id`                   | `description` | `Use your invited staff account to access your loan agency workspace.` |
| `login`                               | Button label  | `Sign in`                                                              |
| `login-id`                            | Button label  | `Continue`                                                             |
| `login-password`                      | `title`       | `Welcome back`                                                         |
| `login-password`                      | `description` | `Enter your password to continue to your Durbash workspace.`           |
| `login-password`                      | Button label  | `Sign in`                                                              |

## Verification

Auth0 confirmed **All changes are live** after **Save And Publish**; text saves
were also confirmed. The actual hosted form was opened using the
**Durbash Staff — Local** client, and its Durbash logo and title rendered.
See the [hosted login screenshot](../../artifacts/ui/durbash-auth0-login.png).

A fresh authenticated round trip was not performed. Existing OIDC application
code and the staff implementation were not changed by this branding work.
The existing signed-in local portal at `http://127.0.0.1:5173` remained connected
with its Owner session; that does not establish a fresh login result.

The hosted form retained its inherited **Sign up** and **Continue with Google**
options. Auth0 displayed its existing **Dev Keys** notice that one or more
connections use Auth0 development keys and should not be used in production.
This is a development connection limitation, not a branding defect. Production
social credentials and the custom domain remain future setup work.

## Maintain or recreate

1. Select tenant `dev-t7rrharpt3k30hty` in the Auth0 dashboard and open
   **Branding → Universal Login**. Review the tenant-wide impact before editing.
2. Apply the logo, colors, and layout values above, review the preview, then
   choose **Save And Publish** and confirm that the changes are live.
3. Open **Edit text**, select English, and apply the listed fields to the
   `login`, `login-id`, and `login-password` prompts. Save each edited prompt.
4. Open a fresh authorization flow from the Durbash Staff application and check
   the logo, copy, contrast, and responsive layout. Complete sign-in and verify
   the application callback when validating authentication end to end.

For rollback, restore the specific previous field values and republish or save
the affected prompts. Record those values before future edits. Avoid resetting
the whole theme or unrelated tenant settings.

## Future custom domain

`login.durbash.com` is **not enabled**. The Auth0 Custom Domains page required
credit-card verification, including for the free custom-domain option. No
billing or DNS changes were made.

Before enabling a custom domain, verify the tenant's current Auth0 eligibility
and complete the required account verification. Then configure and validate
the prescribed DNS records and coordinate the application's and server's OIDC
issuer and endpoint configuration. Perform a complete login, callback, session,
and logout check after that coordinated change; publishing login branding alone
does not validate a custom-domain migration.
