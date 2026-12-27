# @omnidotdev/vortex-worker

## 0.3.0

### Minor Changes

- [#96](https://github.com/omnidotdev/vortex-worker/pull/96) [`e8722c9`](https://github.com/omnidotdev/vortex-worker/commit/e8722c937690c64695e9d2e4a5682390676d23f6) Thanks [@coopbri](https://github.com/coopbri)! - Email steps accept a `fallbackFrom` sender. When Herald refuses the step's sender address, for example because its domain is not verified yet, the email is sent once more from the fallback sender instead of failing.

- [#93](https://github.com/omnidotdev/vortex-worker/pull/93) [`ba4c319`](https://github.com/omnidotdev/vortex-worker/commit/ba4c319d8e4b2c8497da9c3a5ada122c8acd4aa0) Thanks [@coopbri](https://github.com/coopbri)! - Email steps accept a `replyTo` address, so replies to a workflow email can go to a different inbox than the sender.

- [#94](https://github.com/omnidotdev/vortex-worker/pull/94) [`0a4036f`](https://github.com/omnidotdev/vortex-worker/commit/0a4036f10939bec0c82ee335bfad90167ccff0a3) Thanks [@coopbri](https://github.com/coopbri)! - HTML email steps now escape every template value they insert into the body, so data from an event shows as text instead of being read as HTML; a step whose body is complete HTML it built itself opts out with `trustedHtml: true`. Email subjects are kept to one line, and an address containing a line break is refused.

- [#103](https://github.com/omnidotdev/vortex-worker/pull/103) [`260e7b6`](https://github.com/omnidotdev/vortex-worker/commit/260e7b669544bbf5d261aa4d78870ebc5ecf7bdf) Thanks [@coopbri](https://github.com/coopbri)! - Email steps outside the Omni platform workspace now send from the workspace's own verified Herald domain and count against the workspace's own Herald plan. A step that sets attachments now fails, since attachments were never sent.

### Patch Changes

- [#90](https://github.com/omnidotdev/vortex-worker/pull/90) [`6396e9b`](https://github.com/omnidotdev/vortex-worker/commit/6396e9bc5d0f11bd93444fcd5660a130efdd218a) Thanks [@coopbri](https://github.com/coopbri)! - Platform system workflows can now read `BIFROST_API_URL` and `BIFROST_JOBS_KEY`, so a scheduled workflow can call Bifrost's job endpoints (the staff reminder digest).

- [#101](https://github.com/omnidotdev/vortex-worker/pull/101) [`f76e199`](https://github.com/omnidotdev/vortex-worker/commit/f76e19963ee86cc8e0e69f295d9bf1801f0a0189) Thanks [@coopbri](https://github.com/coopbri)! - A run cancelled while its steps are still running now stays cancelled instead of being marked completed or failed when they finish.

- [#95](https://github.com/omnidotdev/vortex-worker/pull/95) [`31633e1`](https://github.com/omnidotdev/vortex-worker/commit/31633e1c46e5aa08765278c825a2d65ab676aed5) Thanks [@coopbri](https://github.com/coopbri)! - A code step whose sandbox cannot start now fails right away with a clear error instead of running until its timeout.

- [#99](https://github.com/omnidotdev/vortex-worker/pull/99) [`d1e6b4e`](https://github.com/omnidotdev/vortex-worker/commit/d1e6b4e67a7c1b288f6823f5a42405693368b03e) Thanks [@coopbri](https://github.com/coopbri)! - A collect step in a run with no workspace, or with a correlation value that is not valid text, now fails instead of waiting forever, and such a value in an incoming event no longer stops the event from completing other collect steps.

- [#101](https://github.com/omnidotdev/vortex-worker/pull/101) [`f76e199`](https://github.com/omnidotdev/vortex-worker/commit/f76e19963ee86cc8e0e69f295d9bf1801f0a0189) Thanks [@coopbri](https://github.com/coopbri)! - A collect step now pauses its run until its events arrive or it times out, then continues from the next step, and a collect inside a loop or other block fails instead of skipping the wait.

- [#105](https://github.com/omnidotdev/vortex-worker/pull/105) [`75ff38c`](https://github.com/omnidotdev/vortex-worker/commit/75ff38ca1621fe113ef6e8411c0252269f444265) Thanks [@coopbri](https://github.com/coopbri)! - Account and workspace deletion events can now be retried for about a day, so a receiver that is down for hours still gets them. When one is finally given up on, operators get at most one email an hour, with no account or workspace details.

- [#106](https://github.com/omnidotdev/vortex-worker/pull/106) [`2ad3caa`](https://github.com/omnidotdev/vortex-worker/commit/2ad3caab0019716c40f7efc18d39bf40aaf25dff) Thanks [@coopbri](https://github.com/coopbri)! - Operators now get an email when an account or workspace deletion has been failing to deliver for about 20 minutes, instead of only when Vortex gives up on it a day later.

- [#104](https://github.com/omnidotdev/vortex-worker/pull/104) [`4bca1a6`](https://github.com/omnidotdev/vortex-worker/commit/4bca1a64ff149d7804460f9aa31d0de2a7d2c1c8) Thanks [@coopbri](https://github.com/coopbri)! - When Vortex gives up on a subscription delivery, the worker now emails an alert through Herald, at most once an hour per subscription. Set `ALERT_EMAIL_TO` and `ALERT_EMAIL_FROM` to turn it on.

- [#92](https://github.com/omnidotdev/vortex-worker/pull/92) [`52be651`](https://github.com/omnidotdev/vortex-worker/commit/52be6519f0b204a0fa75319982e8842dfea73086) Thanks [@coopbri](https://github.com/coopbri)! - `INTERNAL_API_SECRET` can be rotated without refused event pushes: set the optional `INTERNAL_API_SECRET_PREVIOUS` to the value being retired and the worker accepts both until you unset it.

- [#98](https://github.com/omnidotdev/vortex-worker/pull/98) [`ab291d8`](https://github.com/omnidotdev/vortex-worker/commit/ab291d8a88ecf0b6f6ae6c17739279155db045dc) Thanks [@coopbri](https://github.com/coopbri)! - Events now only start workflows, use event schemas and resume waiting collect steps within their own workspace.

- [#100](https://github.com/omnidotdev/vortex-worker/pull/100) [`fe22e9f`](https://github.com/omnidotdev/vortex-worker/commit/fe22e9f2245af2fe7a23996bbb5af8b91e44c159) Thanks [@coopbri](https://github.com/coopbri)! - Workflows outside the Omni platform workspace can no longer run the internal email render plugin.

- [#92](https://github.com/omnidotdev/vortex-worker/pull/92) [`52be651`](https://github.com/omnidotdev/vortex-worker/commit/52be6519f0b204a0fa75319982e8842dfea73086) Thanks [@coopbri](https://github.com/coopbri)! - Run history no longer stores credentials. A failed run or step stores its error with Authorization values, auth tokens, and any value of a worker secret redacted, and step results redact a worker secret even under a plain input name. A step of an unknown type now fails with `Unknown step type "<type>" in step "<id>"` instead of an error that repeated the whole step.

- [#101](https://github.com/omnidotdev/vortex-worker/pull/101) [`f76e199`](https://github.com/omnidotdev/vortex-worker/commit/f76e19963ee86cc8e0e69f295d9bf1801f0a0189) Thanks [@coopbri](https://github.com/coopbri)! - A step duration with a unit other than ms, s, m, or h, such as `1d`, now fails the step instead of running as 1 second.

- [#102](https://github.com/omnidotdev/vortex-worker/pull/102) [`5593be8`](https://github.com/omnidotdev/vortex-worker/commit/5593be8e7fae3e2101182fe8fdfbf3aad119701d) Thanks [@coopbri](https://github.com/coopbri)! - Email steps in workflows outside the Omni platform workspace now fail with a clear error instead of sending from Omni's own sender. They will send from the workspace's own verified Herald domain once that is available.

## 0.2.0

### Minor Changes

- [#87](https://github.com/omnidotdev/vortex-worker/pull/87) [`8c16dea`](https://github.com/omnidotdev/vortex-worker/commit/8c16deae3b1ae8c9c1edb4041cdc2adc1a91baff) Thanks [@coopbri](https://github.com/coopbri)! - Deliver to encrypted subscription target URLs
  
  vortex-api now stores subscription target URLs encrypted, since a URL can carry a webhook credential. The worker decrypts the target with `ENCRYPTION_KEY` (the same key as vortex-api) right before each delivery attempt, and never logs or stores it. Targets stored before encryption keep delivering. A target that cannot be decrypted fails the attempt with error class `target` and is retried, so fixing the key lets it finish; the worker warns at boot when `ENCRYPTION_KEY` is unset.

## 0.1.0

### Minor Changes

- [#79](https://github.com/omnidotdev/vortex-worker/pull/79) [`c3a530c`](https://github.com/omnidotdev/vortex-worker/commit/c3a530c8861dc57e6fb6c971ca268651db43c34e) Thanks [@coopbri](https://github.com/coopbri)! - Sign every subscription delivery with a timestamp too: deliveries now carry `X-Vortex-Timestamp` and `X-Vortex-Signature-V2` (an HMAC over `<timestamp>.<body>`), so receivers can reject replayed deliveries. The existing body-only signature header is unchanged

- [#86](https://github.com/omnidotdev/vortex-worker/pull/86) [`44634fc`](https://github.com/omnidotdev/vortex-worker/commit/44634fc4bfca14d317c973917edba95568835c0f) Thanks [@coopbri](https://github.com/coopbri)! - Honor subscription conditions on delivery
  
  A subscription's optional CEL `condition` is evaluated against each matching event, and the event is delivered only when it is true. A condition that does not parse or evaluate matches nothing. Requires the vortex-api migration that adds the `condition` column, so deploy vortex-api first.

- [#70](https://github.com/omnidotdev/vortex-worker/pull/70) [`8ae69bf`](https://github.com/omnidotdev/vortex-worker/commit/8ae69bf9e26e1cfa7c664bb5adebccdc0a47c950) Thanks [@coopbri](https://github.com/coopbri)! - Agent and model registry steps now run through Synapse, the Omni AI gateway, by default. A step that names no provider uses the `auto` model and the Synapse key connected in your workspace integrations. Steps that name a provider such as OpenAI or Anthropic keep calling it with that provider's key, now looked up from your workspace integrations when the step does not pass one. A Synapse key is never sent to any other host, and a stored key is never sent to a custom endpoint.

### Patch Changes

- [#71](https://github.com/omnidotdev/vortex-worker/pull/71) [`0a133ea`](https://github.com/omnidotdev/vortex-worker/commit/0a133ea03a7832bd8549ffb46eaa6de1381d4d1a) Thanks [@coopbri](https://github.com/coopbri)! - AI Agent nodes added from the workflow editor now run instead of failing with an unknown action.

- [#80](https://github.com/omnidotdev/vortex-worker/pull/80) [`e8b7cf6`](https://github.com/omnidotdev/vortex-worker/commit/e8b7cf6f2b863f755961c9937db496fb45ef28ae) Thanks [@coopbri](https://github.com/coopbri)! - Events are now only remembered as processed once their webhook deliveries and workflow runs are recorded. A routing failure is retried a few times before the event goes to the dead-letter queue, instead of the event being skipped as a duplicate for 24 hours. A retried event does not deliver a webhook or start a workflow run twice, and two worker replicas still never route the same event at the same time.

- [#67](https://github.com/omnidotdev/vortex-worker/pull/67) [`6f3b037`](https://github.com/omnidotdev/vortex-worker/commit/6f3b0374036d4ddddcb6892ec1cc7c752947151a) Thanks [@coopbri](https://github.com/coopbri)! - Tightened workspace isolation for MCP servers: workflows only use their own workspace's servers, over remote transports.

- [#81](https://github.com/omnidotdev/vortex-worker/pull/81) [`82eaaf1`](https://github.com/omnidotdev/vortex-worker/commit/82eaaf18deed994a65ced8fd41ea4cacdeddd046) Thanks [@coopbri](https://github.com/coopbri)! - Workflow runs start again for workspaces whose plan limits the billing service sends as numbers. The monthly run cap read every limit as text and failed on a number, so each event-started run failed to dispatch and went to the dead-letter queue (this stopped Fractal's notification emails). Limits are now read as numbers, numeric text, booleans, or `unlimited`, and anything else still falls back to the plan's default rather than unlimited.

- [#76](https://github.com/omnidotdev/vortex-worker/pull/76) [`a9d8bda`](https://github.com/omnidotdev/vortex-worker/commit/a9d8bda349fd3b14c45b32ca85ab0058690fba24) Thanks [@coopbri](https://github.com/coopbri)! - Hardened outbound requests from workflows, triggers, event subscriptions, plugins, and MCP servers: targets on internal or private networks are refused, connections are pinned to the checked address, and every redirect is re-checked. Broker, database, queue, and storage connections are checked on every connect. Subworkflow and stored Rivet graph steps now only use the workspace's own workflows and graphs, Redis triggers and Valkey queue steps must name their own server, and in-memory queues are kept per workspace. The unused internal step-execution endpoint was removed.

- [#68](https://github.com/omnidotdev/vortex-worker/pull/68) [`0a2a687`](https://github.com/omnidotdev/vortex-worker/commit/0a2a687aa729de701ff976632e5ee1c3837f85c0) Thanks [@coopbri](https://github.com/coopbri)! - Tightened workspace isolation for plugin data.

- [#72](https://github.com/omnidotdev/vortex-worker/pull/72) [`ff3158f`](https://github.com/omnidotdev/vortex-worker/commit/ff3158f8c7de7951524622440dbd720242d43e1c) Thanks [@coopbri](https://github.com/coopbri)! - Stop writing email addresses to the logs. Email sends from the built-in email action now log only the recipient count and message id, by moving to `@omnidotdev/providers` v0.2.0. The same upgrade forwards cc, bcc, and reply-to to Herald, keeps the sender display name, and retries a send once or twice when Herald is briefly unavailable.

- [#75](https://github.com/omnidotdev/vortex-worker/pull/75) [`8b72438`](https://github.com/omnidotdev/vortex-worker/commit/8b72438d18ada2662cfd0e01264bb617885aa5f0) Thanks [@coopbri](https://github.com/coopbri)! - Enforce the workspace's monthly run cap on every run the worker starts
  
  Every trigger runner (Kafka, MQTT, SSE, WebSocket, Redis, NATS, AMQP, SQS, gRPC, CDC, S3, polling, GraphQL subscription), the schedule flusher, the event router (single and batched dispatch), and subworkflow starts now admit each run through one shared check before inserting it. The check counts the run in vortex-api's durable `usage_counter` against the workspace's `max_executions_per_month` entitlement, resolved with the same never-unlimited semantics as vortex-api (no billing account is the free tier, an Aether outage keeps the last plan seen). Previously these paths started runs with no cap at all.
  
  At the cap the run is skipped and the refusal is made visible: a terminal `cancelled` run carrying a "Run limit reached" message is written to the workflow's run history (at most once per workflow per hour), the refusal is logged, and it is reported to Aether as `rejected_executions`. A subworkflow refused at the cap fails its step with the same message. Self-hosted deployments without `BILLING_API_URL` stay uncapped.
  
  The counter table ships with vortex-api; until that migration has run, the worker enforces the cap from this month's run history instead, so deploy order does not matter.

- [#78](https://github.com/omnidotdev/vortex-worker/pull/78) [`893708e`](https://github.com/omnidotdev/vortex-worker/commit/893708e3b8826d22f4ec981b3f87417181604eac) Thanks [@coopbri](https://github.com/coopbri)! - Event schema validation now compiles the registered JSON Schema draft 2020-12 schemas (previously they failed to compile), picks the dialect from each schema's `$schema`, and recompiles a schema when it changes instead of serving a stale copy until restart.

- [#85](https://github.com/omnidotdev/vortex-worker/pull/85) [`6d74fbe`](https://github.com/omnidotdev/vortex-worker/commit/6d74fbeaa8e55b6661ffff63910966576e9dd683) Thanks [@coopbri](https://github.com/coopbri)! - Workflow step results are no longer written to the worker's logs, since they can contain customer data such as member email addresses. Results are still kept in each run's history.

- [#77](https://github.com/omnidotdev/vortex-worker/pull/77) [`fe10e82`](https://github.com/omnidotdev/vortex-worker/commit/fe10e820b2d5cb3092606d29358e3c840dd54b11) Thanks [@coopbri](https://github.com/coopbri)! - Webhook subscriptions that use a payload transform now record their deliveries, so failed deliveries are retried with backoff and dead-lettered instead of being silently dropped. Each attempt carries stable `X-Vortex-Event-Id` and `X-Vortex-Delivery-Id` headers for receiver dedupe.

- [#82](https://github.com/omnidotdev/vortex-worker/pull/82) [`46e3d2d`](https://github.com/omnidotdev/vortex-worker/commit/46e3d2d3da452daf2b3338024abb70ac1506267f) Thanks [@coopbri](https://github.com/coopbri)! - The worker now warns at boot when `VORTEX_API_KEY` is not set, since without it the Fractal email workflow cannot check recipients against the Vortex email suppression list (it then sends with Herald's suppressions only). The key must equal vortex-api's `EMAIL_SUPPRESSION_LOOKUP_KEY` and authorizes that lookup and nothing else.

- [#66](https://github.com/omnidotdev/vortex-worker/pull/66) [`f055ad3`](https://github.com/omnidotdev/vortex-worker/commit/f055ad37dc1da2b3ae9b07d392eb8d5fefa8892d) Thanks [@coopbri](https://github.com/coopbri)! - Tightened what workflow templates can access, so templates can no longer read server settings.
