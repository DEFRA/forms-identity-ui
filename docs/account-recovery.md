# Account recovery

Account recovery lets a user who can no longer access the email address on
their sign-in change it to a new address, then sign in. The user starts it
from the "I can't access my email" link on the "Enter your email address"
sign-in page.

The user proves who they are with the phone number on their account. They
then give a new email address and prove that they hold it. The email address
on the account is changed, the account's other sessions are ended, and the
user is signed in.

Jira: DF-1175 (the feature) and DF-1176 (error handling on the first page).
See also [DF-1176: Unsuccessful account recovery](../df-1176--unsuccessful-account-recovery/changes.md).

> **Check the live config.** Times and limits in this document are the
> defaults in code. Each environment can override them.

## Contents

- [Systems involved](#systems-involved)
- [The user journey](#the-user-journey)
- [How it works](#how-it-works)
- [Why it works this way](#why-it-works-this-way)
- [Notes for maintainers](#notes-for-maintainers)
- [Where the code is](#where-the-code-is)

## Systems involved

![Systems involved in account recovery](media/components.svg)

| Service            | Role in account recovery                                                                                                                                                                                                                     |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| forms-identity-ui  | The OIDC provider and its pages. Serves the recovery pages under `/interaction/{uid}/recover/...`, sends back-channel logout to clients, and finishes the sign-in.                                                                           |
| forms-identity-api | Holds the accounts, codes and OIDC data. Owns every rule: matching the account, the phone number format, the order of the steps, request limits, the email change, ending sessions, sending messages and auditing. Routes are `/recovery/*`. |
| forms-runner       | The OIDC client the user signs in to. It needs no recovery-specific code, but handles a sign-in that expired at the provider (see [Expired sign-ins](#expired-sign-ins)) and receives back-channel logout.                                   |
| forms-audit-api    | Stores the audit messages that forms-identity-api publishes. It needs a version of `@defra/forms-model` that knows the two new message types.                                                                                                |

## The user journey

![Account recovery page flow](media/journey.svg)

All pages are relative to `/interaction/{uid}/`.

| Page                                         | Purpose                                                                                                          |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `recover/cant-access`                        | The user enters the email address they cannot access and the phone number on their account.                      |
| (no-match page, no address)                  | Shown when the details do not match an account. The user can try again or create a new sign-in.                  |
| `recover/register` (POST only)               | Keeps the phone number in the session and sends the user to the usual sign-in.                                   |
| `recover/check-phone`                        | The user enters the code sent by SMS.                                                                            |
| `recover/check-phone/expired`                | The SMS code has expired or has been used.                                                                       |
| `recover/get-security-code`                  | Sends the SMS code again. It is a page with a button because sending a code changes state, so it must be a POST. |
| `recover/new-email`                          | The user enters a new email address.                                                                             |
| `recover/check-new-email`                    | The user enters the code sent to the new email address. A correct code completes the recovery.                   |
| `recover/check-new-email/expired`            | The email code has expired or has been used.                                                                     |
| `recover/check-new-email/resend` (POST only) | Sends the email code again.                                                                                      |
| `recover/email-changed`                      | Confirms the change. Its button signs the user in and returns them to the client.                                |

All pages are available in English and Welsh.

## How it works

![Account recovery sequence](media/sequence.svg)

### State and the order of the steps

forms-identity-ui keeps no recovery state of its own, apart from two short-lived
session entries (see [Signing in](#signing-in)). The state is held by
forms-identity-api as two OTP records in the `otps` collection, keyed on the
interaction uid and a purpose:

| Purpose                 | Target                        | Created by             |
| ----------------------- | ----------------------------- | ---------------------- |
| `RECOVERY_VERIFY_PHONE` | Phone number, E.164 format    | `POST /recovery/start` |
| `RECOVERY_VERIFY_EMAIL` | New email address, lower case | `POST /recovery/email` |

Each record holds the account id, a hash of the code (argon2), an expiry, an
attempt count, and the flags `verified` and `consumed`. forms-identity-ui
hashes the uid (SHA-256) before it sends it, as it does on every other call.

forms-identity-api enforces the order of the steps from these records:

- `POST /recovery/email` needs a phone record that is verified and not consumed.
  It reads the account from that record.
- `POST /recovery/complete` needs both records verified and not consumed, for
  the same account.
- The resend routes need a record that is not yet verified.

forms-identity-ui also reads the records (`GET /otp/{uid}/{purpose}`), but only
to decide which page to show. For example, a GET of a later page with no
earlier step goes back to `recover/cant-access`. Do not rely on these UI checks
for security; the API checks are the ones that matter.

No API route accepts an account id from the caller. The account is found from
the email address in the first step, and read from the OTP records after that.

### Matching the account

`POST /recovery/start`:

1. Converts the phone number to E.164. It accepts UK and international mobile
   numbers and the Ofcom test range (07700 900000 to 07700 900999). Any other
   number gives `invalid-phone`.
2. Finds the account by email address (lower case, not deleted).
3. Compares the phone number exactly with the number on the account. Account
   numbers are stored in E.164, so no other normalisation is needed.
4. If there is no match, it records an audit event and answers `not-matched`.
   Nothing is sent.
5. If there is a match, it issues an SMS code.

The answer is `not-matched` whether the email address has no account or the
phone number is wrong. Only the audit record holds the reason.

`POST /recovery/phone/check` checks only the phone number format, with the
same rule. The UI calls it only when the email address field has an error, so
that the page can show both errors together (DF-1176). It reads no data and
sends nothing.

### Codes and request limits

Codes are issued by the same `issueCode` function as for sign-in and account
changes, so the same rules apply:

- A code is valid for `OTP_TTL_SECONDS` (default 900 seconds).
- A code allows `OTP_MAX_ATTEMPTS` wrong entries (default 5).
- Requests are counted per target (the phone number or the email address),
  not per interaction. More than `OTP_LOCKOUT_MAX_REQUESTS` (default 5) in
  `OTP_LOCKOUT_WINDOW_SECONDS` (default 7200) locks the target out for
  `OTP_LOCKOUT_DURATION_SECONDS` (default 7200). The UI then shows the
  locked-out page.
- A resend replaces the code in the same record.

When the SMS code is verified, its record's expiry is extended by
`OTP_TTL_SECONDS` again, so the user has time to enter and verify a new email
address.

The SMS resend checks that the phone number on the account has not changed
since the first step. If it has, the resend is refused and the user starts
again.

### Completing the recovery

`POST /recovery/complete` does the following:

1. Checks the email code and marks it verified, in a MongoDB transaction.
2. In a second transaction (`applyEmailChange` in `account-service.js`, shared
   with the "change email address" journey):
   - reads both verified OTP records and the account again
   - changes the email address on the account
   - marks both OTP records consumed
   - clears the request counts for the phone number and the new email address
   - writes the `AccountRecovered` and `SignIn` audit events
3. Sends an "email address changed" email to the new address and to the
   previous address.
4. Ends every session of the account, and deletes its grants and tokens
   (`endAccountSessions` in `oidc-repository.js`).
5. Answers `signed-in` with the account id and the client sessions it ended.

If another account takes the new address between steps 1 and 2, the unique
index on the email address makes the transaction fail. The API then answers
`already-in-use`, and the UI asks for another address.

Steps 3 and 4 run after the change is saved. If they fail, the error is logged
and the user is still signed in.

### Ending other sessions

Recovery ends every other session of the account, because whoever can access
the previous email address may be signed in.

forms-identity-api deletes the session, grant and token records directly in
MongoDB. This does not go through oidc-provider, so the provider does not send
its own back-channel logout. Only forms-identity-ui holds the signing keys for
a logout token, so the API returns the ended sessions (`clientId` and `sid`
for each client) and forms-identity-ui sends the back-channel logout
(`src/server/oidc/backchannel-logout.js`). forms-runner receives it at
`/auth/backchannel-logout` and ends its own session for that `sid`.

A client that cannot be reached is logged and skipped.

### Signing in

When the email code is correct, forms-identity-ui stores
`{ uid, accountId }` in the session (`SESSION_KEY_RECOVERED_ACCOUNT`) and
redirects to `recover/email-changed`. The user is not signed in yet.

The POST of `recover/email-changed` reads the account id from the session,
clears the entry, and calls `finishLogin`, which completes the OIDC
interaction. The account id never comes from the request, and the entry only
works for the interaction that set it, and only once.

The other session entry is `SESSION_KEY_REGISTRATION_PHONE`. It holds the
phone number when the user chooses "create a new sign-in" on the no-match
page, so that the phone page of the usual sign-in is filled in.

### Messages sent

| Message               | Sent to                     | Notify template setting                                                  |
| --------------------- | --------------------------- | ------------------------------------------------------------------------ |
| Security code (SMS)   | Phone number on the account | `NOTIFY_OTP_SMS_ENGLISH_TEMPLATE_ID`, `NOTIFY_OTP_SMS_WELSH_TEMPLATE_ID` |
| Security code (email) | New email address           | `NOTIFY_OTP_ENGLISH_TEMPLATE_ID`, `NOTIFY_OTP_WELSH_TEMPLATE_ID`         |
| Email address changed | New and previous addresses  | `NOTIFY_EMAIL_CHANGED_TEMPLATE_ID`                                       |

The language comes from the user's language on the page (`en-GB` or `cy`).
The email-changed template holds only `((subject))` and `((content))`. The
text for both languages is in `src/helpers/notice-content.js` in
forms-identity-api.

The code messages can name the service the user is signing in to. The client
passes `service_name` in the pushed authorization request. The browser can
change this value, so forms-identity-api shortens it and removes URL-like
words before it puts it in a message.

### Audit

| Event                           | CDP audit (`@defra/cdp-auditing`)                                    | Published message (SNS, stored by forms-audit-api)                      |
| ------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Details do not match an account | `RecoveryDetailsNotMatched`: uid, email and phone as entered, reason | `IDENTITY_RECOVERY_DETAILS_NOT_MATCHED`: uid and reason only            |
| Code issued                     | `OtpIssued`: uid, purpose, request count                             | none                                                                    |
| Recovery completed              | `AccountRecovered`: uid, phone, old and new email                    | `IDENTITY_ACCOUNT_RECOVERED`: account id, uid, phone, old and new email |
| User signed in                  | `SignIn`                                                             | `IDENTITY_SIGN_IN_SUCCESSFUL`                                           |

The reason is `EMAIL_NOT_FOUND` or `PHONE_NOT_MATCHED`
(`IdentityRecoveryNotMatchedReason` in `@defra/forms-model`).

The published not-matched message leaves out the email address and phone
number, because they are unverified and may belong to someone else. The CDP
audit record keeps them for investigation.

A completed recovery publishes `IDENTITY_ACCOUNT_RECOVERED`, not
`IDENTITY_EMAIL_ADDRESS_UPDATED`. Before this change, a recovery would have
been counted as an email address update.

### Expired sign-ins

The recovery journey has more pages than a sign-in, so a user is more likely
to reach the end of the interaction lifetime (`OIDC_TTL_INTERACTION`). When
the interaction has expired, oidc-provider has deleted it, and the user would
otherwise be stuck on the timed-out page.

![Return to the client after an expired interaction](media/expired-interaction.svg)

forms-identity-ui now remembers the client's `redirect_uri` and `state` for
each interaction in the user's session (up to 5 interactions,
`src/server/services/interaction-return.js`). When an interaction has expired,
it redirects to the client with `error=login_required`, the original `state`
and `iss`. forms-runner matches the state to its pending sign-in and starts a
new sign-in with the same return URL. A finished interaction is forgotten, so
pressing Back after sign-in shows the timed-out page and does not start a new
sign-in.

## Why it works this way

- **The phone number is the second factor.** The account holds only an email
  address and a mobile number. If the user cannot access the email address,
  the phone number is the only other thing they can prove they hold.
- **The user must also prove they hold the new address.** Otherwise a typing
  error would lock the user out of their account again.
- **The same answer for an unknown email address and a wrong phone number.**
  The form cannot be used to find out whether an email address has an account.
  `already-in-use` for the new address is only shown after the SMS code is
  verified, so it does not tell a stranger which addresses are in use.
- **All rules are in forms-identity-api.** The UI never accepts a phone number
  that the API later refuses, and there is only one phone number library and
  one set of rules. This is also why the UI calls `/recovery/phone/check`
  rather than validate the format itself.
- **The state is in the OTP records, not the UI session.** The API can check
  the order of the steps for itself, and the UI cannot be made to skip a step.
- **Checking the code and changing the email address is one call.** A
  verified email code never waits for a separate step that might not happen.
- **The change, the spent codes and the audit commit together.** Audit
  publishing runs inside the transaction, so a failed publish rolls the
  change back. This matches the other account changes.
- **Emails to both addresses.** The previous owner of the address learns of
  the change and can act if they did not make it.
- **Other sessions are ended.** Someone who can access the old address may be
  signed in; recovery must remove their access.
- **Sign-in waits for the confirmation page.** The user sees the new address
  before they return to the service. An earlier version showed a banner in
  forms-runner instead (through an `amr` claim); this was removed so that
  clients need no recovery-specific code.
- **"Create a new sign-in" does not send a code to the old address.** The user
  has said they cannot access it, so the email field starts empty and only the
  phone number is carried over.

## Notes for maintainers

### Deployment order

1. Publish `@defra/forms-model` with `IDENTITY_ACCOUNT_RECOVERED`,
   `IDENTITY_RECOVERY_DETAILS_NOT_MATCHED` and `IdentityRecoveryNotMatchedReason`
   (4.0.9 or later).
2. Deploy forms-audit-api with that version. It validates each incoming
   message against the forms-model schema. A message it does not know is not
   deleted from the queue, and ends on the dead-letter queue. It can be
   redriven after the upgrade.
3. Set `NOTIFY_EMAIL_CHANGED_TEMPLATE_ID` on forms-identity-api. It is
   required and has no default. The OTP template settings were also split by
   language (`NOTIFY_OTP_ENGLISH_TEMPLATE_ID`, `NOTIFY_OTP_WELSH_TEMPLATE_ID`,
   `NOTIFY_OTP_SMS_ENGLISH_TEMPLATE_ID`, `NOTIFY_OTP_SMS_WELSH_TEMPLATE_ID`).
4. Deploy forms-identity-api. It must be live before forms-identity-ui, as the
   UI calls the new `/recovery/*` routes. It also adds indexes on
   `payload.accountId` for the session, grant and token collections at
   startup.
5. Deploy forms-runner, so that it handles `error=login_required`.
6. Deploy forms-identity-ui.

The branches also contain the pushed authorization request (PAR) work from
DF-1500, which forms-identity-ui now requires. forms-runner must send PAR
before forms-identity-ui enforces it.

### Testing with test accounts

Test accounts use an email address on `example.forms.defra.gov.uk` and an
Ofcom test phone number. No message is sent to them; the code is kept in the
`test-otps` collection instead (see `docs/test-sign-in.md` in
forms-identity-api).

- The SMS code is kept under the account's current email address, with the
  purpose `RECOVERY_VERIFY_PHONE`.
- The email code is kept under the new address, with the purpose
  `RECOVERY_VERIFY_EMAIL`. Use a new address on the test domain too,
  otherwise a real email is sent.
- A test phone number entered with the email address of a real account is a
  mismatch, not a format error.

### Things to know

- **Failed audit publishing stops the recovery.** If SNS or the audit logger
  fails inside the transaction, the email change is rolled back and the user
  sees an error. A transaction retry can publish a message twice.
- **The not-matched path is not rate limited.** Requests are only counted when
  a code is issued, so a user can submit the first page many times. Each
  attempt writes a `RecoveryDetailsNotMatched` audit event and publishes a
  message, so repeated attempts are visible.
- **forms-audit-api metrics do not count the new events.**
  `src/service/metrics-signin.js` counts `IDENTITY_EMAIL_ADDRESS_UPDATED` but
  not `IDENTITY_ACCOUNT_RECOVERED` or `IDENTITY_RECOVERY_DETAILS_NOT_MATCHED`.
  The records are stored, but they do not appear in the sign-in metrics. Add
  them if the metrics must include recoveries.
- **Notices and session ending can fail silently.** They run after the change
  is saved, so failures are only logged (`[emailChangedNotice]` and
  `[accountRecovered]` in the forms-identity-api logs).
- **A client without a back-channel logout URI is not told.** Its own session
  continues until it next refreshes its tokens, which then fails because the
  grants were deleted.
- **The email change is shared with the "change email address" journey.**
  A change to `applyEmailChange` affects both. The caller passes the two
  purposes and an audit function.
- **The UI page checks are for display only.** If you add a step, add its
  check to forms-identity-api first.
- **Status strings must match in both services.** The API answers with a
  `status` string, and the UI branches on the same strings in
  `src/server/services/outcomes.js`.

## Where the code is

### forms-identity-ui

| File                                          | Contents                                                                                                       |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `src/server/routes/recovery.js`               | The recovery routes. Each route has a comment that says when it is reached, what it needs and how it responds. |
| `src/server/services/recovery-service.js`     | Turns API answers into journey outcomes.                                                                       |
| `src/server/lib/identity-api.js`              | The calls to `/recovery/*`.                                                                                    |
| `src/server/oidc/backchannel-logout.js`       | Sends back-channel logout for ended sessions.                                                                  |
| `src/server/services/interaction-return.js`   | Returns the user to the client after an expired interaction.                                                   |
| `src/server/views/interaction/recover-*.html` | The page templates.                                                                                            |
| `src/server/routes/recovery.test.js`          | Route tests.                                                                                                   |

### forms-identity-api

| File                                  | Contents                                                  |
| ------------------------------------- | --------------------------------------------------------- |
| `src/routes/recovery.js`              | The `/recovery/*` routes and payload validation.          |
| `src/services/recovery-service.js`    | The recovery rules.                                       |
| `src/services/account-service.js`     | `applyEmailChange`, shared with the change email journey. |
| `src/services/otp-service.js`         | Issuing and checking codes, and request limits.           |
| `src/services/notice-service.js`      | The email-changed emails.                                 |
| `src/repositories/oidc-repository.js` | `endAccountSessions`.                                     |
| `src/lib/audit.js`, `src/messaging/`  | Audit events and published messages.                      |
| `test/integration/recovery.test.js`   | Integration tests against MongoDB.                        |

### forms-runner

| File                                   | Contents                                                              |
| -------------------------------------- | --------------------------------------------------------------------- |
| `src/server/routes/auth.js`            | The sign-in callback, which starts a new sign-in on `login_required`. |
| `src/server/auth/backchannelLogout.js` | Receives back-channel logout.                                         |

### forms-audit-api

Only the `@defra/forms-model` version changed. The message types are defined
in forms-model (`src/form/form-audit/`).

### Diagrams

The diagrams are in [media](media). The `.puml` files are the source. To
change a diagram, edit the `.puml` file and render it again:

```sh
plantuml -tsvg docs/account-recovery/media/*.puml
```
