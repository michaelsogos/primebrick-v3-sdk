#!/usr/bin/env bun
/**
 * check-standards — zero-dep source scanner enforcing Primebrick standards.
 *
 * Rules (profile `consumer`, for BE + US service repos):
 *   ext-json        `JSON.stringify`/`JSON.parse` — use extJson* (BigInt/Date-safe)
 *   pg-import       `from "pg"` / `require("pg")` — driver access only via dal-pg
 *   pg-pool         `new Pool(` — pools are owned by the Dal gateway
 *   raw-query       `.query(` — raw SQL; use Repository/entity DSL
 *   raw-sql         SQL literals (SELECT…FROM, INSERT INTO, UPDATE…SET,
 *                   DELETE FROM, TRUNCATE/ALTER/CREATE/DROP TABLE, BEGIN/COMMIT)
 *                   inside quoted strings, UPPERCASE keywords only
 *   getPool         `.getPool()` — consumer code must use dal.* proxies
 *   withClient      `withClient` — use dal.transaction(repo => …)
 *   upsert          `.upsert(`/`.upsertMany(` — removed; find → add | update
 *   new-repository  `new Repository(` — use dal.entityService/tableAuditPort
 *   dal-construct   `new Dal(` — consumers never construct Dal; initDal owns
 *                   the gateway singleton
 *   pool-ping       `client|pool|conn.ping(` — raw driver ping; use dal.serverVersion()
 *   column-flag-defaults
 *                   `col.default_visible|sortable|filterable|searchable
 *                   !==|=== false` — column flags are opt-out (absent =
 *                   enabled); read them ONLY via the canonical predicates
 *                   isColumnVisible/isColumnSortable/isColumnFilterable/
 *                   isColumnSearchable in @primebrick/core. The canonical
 *                   implementation file (core/src/columns.ts) is exempt.
 *   entity-nullable-explicit
 *                   In @Entity classes, properties declared `prop?:` or
 *                   `prop: T | null` MUST carry an explicit nullability marker:
 *                   `@Column({ nullable: … })` or an implying decorator
 *                   (@DeletableField / @CloneField / @IsNotColumn). Runtime
 *                   `design:type` inference was removed — it is transpiler
 *                   dependent (esbuild/tsx never emits it; bun collapses
 *                   unions to the concrete type). Without an explicit option,
 *                   an optional property silently snapshots as NOT NULL.
 *   entity-type-declared
 *                   In @Entity classes, a column prop whose annotation maps
 *                   to NON-text storage (`Date`, `bigint`, `number`,
 *                   `boolean`, `UUID`, `Decimal`, `Vector`, `ISODate`,
 *                   `ISOTime`, `unknown`/`any`/`object`/`Record`, arrays,
 *                   `Uint8Array`/`Buffer`) MUST carry a decorator-visible
 *                   type declaration: `@Column({ jsType })`, an explicit
 *                   `pgType`, a semantic-pin decorator (@AuditableField /
 *                   @DeletableField / @SynchronizableField), or a
 *                   non-manual @Key (identity keys pin int8). The TS
 *                   annotation is erased at transpile — without the option
 *                   the column silently resolves `pg_type:"text"` at
 *                   runtime (wrong widget, wrong flags, lying contract,
 *                   missing ILIKE text-cast → 42883 on search).
 *                   `string`/string-literal-union and unknown named aliases
 *                   are NOT flagged — they legitimately map to text.
 *                   A declared jsType must MATCH the annotation: `Date`
 *                   takes only "instant", `bigint` only "bigint",
 *                   `Decimal`/`Vector` only their codec; annotations
 *                   without a codec take NO jsType (pgType instead).
 *   truncated-sibling
 *                   A file whose name is a proper prefix of a sibling's name
 *                   with byte-identical content — the signature of a write
 *                   path cut mid-stream (`AG` next to `AGENTS.md`). Delete
 *                   the prefix file.
 *   nav-decl-access
 *                   A `nav-declaration.ts` declaring a ModuleNavDeclaration
 *                   must set module-level `access:` — declared nav is
 *                   exposed surface and ungated exposure is not allowed.
 *                   Static mirror of the enrollment-time
 *                   `validateNavDeclaration` gate (that one is the authority;
 *                   this catches the omission before boot).
 *
 * Profile `lib` (dal-pg itself): `ext-json` + `entity-nullable-explicit` —
 * the library IS the driver wrapper; query/sql/pool rules are its
 * implementation, not violations.
 *
 * Profile `fe` (browser SPA repos): NO base rules — the consumer set encodes
 * server-side contracts (driver boundary, BigInt-safe JSON) that are false
 * positives in browser code. Only config-gated rules fire, exactly the same
 * opt-in mechanism the other repos use.
 *
 * Config-gated rules (activate only via `.devin/check-standards.json` in the
 * repo root — see below):
 *   dal-access      `getDal(`/`initDal(` — data access ONLY inside the
 *                   declared allowlist (gateway, entity-router plumbing,
 *                   bootstrap, approved DB-backed ports, legacy debt). Worker
 *                   services must use `this.dal`/`this.svc` from DomainService.
 *   layer-repo-import
 *                   `from|import|require "…*(-|_)(dal|repo|repository)"` —
 *                   forbidden inside the configured path scopes (transport +
 *                   dispatch layers must call services, never repo wrappers).
 *   raw-switch      `import { …Switch… } from '@primebrick/ui'` — labelled
 *                   booleans MUST render SwitchField (switch-first anatomy).
 *                   Raw Switch is composite-internal only; sanctioned
 *                   composites go in `allowPaths`. Multi-line import lists
 *                   are caught by the structural pass.
 *   raw-divider      `<hr>` elements and divider-shaped flat elements
 *                   (thin `h-px`/`w-px` with a flat `bg-border`-family
 *                   background) — the ONLY legal divider is the Divider
 *                   component from @primebrick/ui (enforcement-over-verification:
 *                   the standard must be unviolatable, not a convention).
 *                   Legitimate non-divider thin lines (structural spines,
 *                   interactive handles) carry an explicit standards-exempt
 *                   with reason — never silent.
 *   button-variant-toolbar
 *                   `variant="soft"` — toolbar action CTAs are solid variants
 *                   only (default/destructive/warning; `outline` for
 *                   secondary). `soft` is reserved for Layout-1 in-card
 *                   secondary CTAs. Scope via `appliesTo` (toolbar dirs).
 *
 * `.devin/check-standards.json` — per-repo rule activation + allowlists:
 *   {
 *     "rules": {
 *       "dal-access":        { "allowPaths": ["db/dal-gateway.ts", …] },
 *       "layer-repo-import": { "appliesTo":  ["controllers/", "modules/mcp/"] }
 *     }
 *   }
 * `allowPaths` = exact srcDir-relative file paths exempt from the rule.
 * `appliesTo`  = path prefixes the rule is restricted to (default: all files).
 *
 * Exemptions — put on the SAME line or the line directly ABOVE the call:
 *   // standards-exempt: <rule-id>[,<rule-id>…] — <reason (required)>
 *   // standards-exempt: all — <reason>
 * File-level (tooling files only — every line is the same sanctioned pattern):
 *   // standards-exempt-file: <rule-id>[,<rule-id>…] — <reason (required)>
 * A missing/short reason is itself a violation.
 *
 * suppress-no-reason (always-on, every profile) — linter/compiler
 * suppression tags (`eslint-disable`, `svelte-ignore`, `@ts-ignore`,
 * `@ts-expect-error`, `@ts-nocheck`) MUST carry an explicit reason: a
 * ` -- <reason>` tail on the same line or an adjacent explanatory
 * comment. A bare suppression is a `suppress-no-reason` violation —
 * non-exemptible, there is never a legal reason to suppress silently.
 *
 *   dal-member-write (consumer profile, always-on)
 *                   `this.dal.<add|update|delete|restore|hardDelete|truncate|
 *                   *Many>` — DomainService members never write raw: writes go
 *                   through `this.svc` (or the owning service for foreign
 *                   entities) so hooks/actor/audit/marker cannot be skipped.
 *                   Reads and infra (find*, transaction, entityService) are
 *                   unaffected; standalone getDal() seams stay governed by
 *                   dal-access allowPaths instead.
 *
 * Governance rules (dal-access, dal-construct, dal-member-write, pg-*,
 * raw-*, upsert, new-repository, withClient, pool-ping) are NEVER
 * suppressible — an
 * inline exemption targeting one is itself a violation
 * (`exempt-governance`). Their only legal exemptions live in
 * `.devin/check-standards.json` `allowPaths`, as reviewable diffs.
 *
 * `dal-access`/`layer-repo-import` are ALWAYS-ON for the consumer
 * profile: a repo's config may narrow their allowPaths/appliesTo, but a
 * repo with NO config is still governed (default allowPaths
 * `db/dal.ts|db/dal-gateway.ts|index.ts`, appliesTo `controllers/`) — a
 * missing opt-in can no longer mean "unguarded".
 *
 * Baseline (declared-debt gate): `.devin/check-standards-baseline.json` in
 * the repo root carries `{ "violations": [{file,rule,text}] }` — entries
 * suppressed on every run; any violation NOT in the baseline fails.
 * Identity = file+rule+full line text (line numbers excluded: insertions
 * elsewhere must not resurrect hidden debt; editing the line IS new debt).
 * Stale entries warn, never fail — hand-delete them (shrinking only).
 * `--write-baseline` was REMOVED (exit 2): debt can never be minted —
 * the only legal doors are code fixes and config-declared allowPaths.
 *
 * Usage:
 *   bun tools/check-standards.ts <srcDir> [--profile=consumer|lib|fe] [--tests]
 * Exit 0 = clean, 1 = violations, 2 = malformed baseline/usage.
 *
 * Auto-scan: when the invoked repo contains `fe/src` (remote-module bundle),
 * that tree is ALWAYS scanned too under the `fe` profile + the same
 * config-gated rules — presence, not config, is the trigger; findings print
 * as `fe/src/<file>`. This is the single canonical tool: repos invoke it via
 * sibling path (`bun ../../primebrick-v3-sdk/tools/check-standards.ts src`).
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
// Zero-dep by contract: the honesty matrix is imported from the sibling
// core checkout BY RELATIVE PATH (workspace layout — same shape in CI:
// checkouts sit side by side). Never @primebrick/core — that would force
// an install step the tool must not need.
import { HONEST_FORMAT_HINTS } from "../../primebrick-v3-core/src/honest-format-hints.ts";
import { SUPPORTED_LANGUAGES } from "../../primebrick-v3-core/src/languages.ts";

type RuleId =
  | "ext-json"
  | "no-console"
  | "pg-import"
  | "pg-pool"
  | "raw-query"
  | "raw-sql"
  | "getPool"
  | "withClient"
  | "upsert"
  | "new-repository"
  | "pool-ping"
  | "entity-nullable-explicit"
  | "entity-type-declared"
  | "column-flag-defaults"
  | "error-detail-stringify"
  | "dal-access"
  | "dal-construct"
  | "dal-member-write"
  | "dal-member-access"
  | "exempt-governance"
  | "layer-repo-import"
  | "i18n-key-ns"
  | "i18n-sql-ns"
  | "i18n-sql-key-ref"
  | "i18n-language-literal"
  | "i18n-key-grammar"
  | "seed-audit-trail"
  | "nav-decl-access"
  | "schema-honest-format"
  | "raw-switch"
  | "raw-divider"
  | "button-variant-toolbar"
  | "docs-wiring"
  | "truncated-sibling"
  | "panel-layout"
  | "panel-content-scroll"
  | "panel-raw-label"
  | "panel-control-id"
  | "panel-select-dropdown"
  | "panel-button-testid"
  | "panel-switch"
  | "panel-search-clearable"
  | "panel-raw-input"
  | "panel-footer-chrome"
  | "panel-footer-start"
  | "panel-footer-cta"
  | "panel-toolbar-tools"
  | "panel-chrome-class"
  | "native-control"
  | "display-coerce"
  | "no-native-dialog"
  | "no-raw-dialog"
  | "field-stock-chrome"
  | "i18n-entity-fallback"
  | "page-scaffold-ownership"
  | "icon-no-fallback"
  | "e2e-wait-budget"
  | "event-bus-ownership"
  | "no-handcrafted-entity-meta"
  | "no-fnf-nats-publish"
  | "no-raw-input-group";

interface Rule {
  id: RuleId;
  pattern: RegExp;
  hint: string;
  /** srcDir-relative paths (normalized to `/`) that never fire the rule. */
  allowPaths?: RegExp;
  /** srcDir-relative path prefixes the rule is restricted to (absent = all). */
  appliesTo?: RegExp;
  /** line-level negative discriminator — a MATCHING line never fires the
   *  rule even when `pattern` matches (sanctioned platform shapes that share
   *  the surface syntax with the banned one, e.g. governed `svc.query`). */
  unless?: RegExp;
  /** scan test files too, even without `--tests` (wire contracts hold in tests). */
  alsoTests?: boolean;
}

const LINE_RULES: Rule[] = [
  { id: "ext-json", pattern: /\bJSON\.(?:stringify|parse)\b|\.json\s*\(\s*\)/, hint: "use extJsonStringify/extJsonParse (or apiFetchExt) — argument-less .json() is a wire read", alsoTests: true },
  // Entity meta is SERVER-AUTHORED — the FE machine renders the meta served
  // by the entity endpoint; authoring the meta vocabulary as object literals
  // in frontend code forges provenance: the entity becomes invisible to the
  // meta plane (censuses, docs extraction, permission UI), action derivation
  // and permission-driven enablement never run, and standard ops get
  // duplicated outside the vocabulary. Fingerprint: meta-table channel keys
  // written as object-literal keys with literal array/object values, or
  // standard-op capability entries (`op: 'delete.single'` shape). Type
  // members carry `?` or type annotations — literal authoring never does.
  // Machine internals declare governed seams via config allowPaths.
  { id: "no-handcrafted-entity-meta", pattern: /^\s*(?:row_custom_actions|bulk_custom_actions|entity_custom_actions|filter_presets)\s*:\s*[\[{]|\bop\s*:\s*['"](?:create|update|delete|restore|purge)\.(?:single|bulk)['"][^}\n]*\b(?:enabled|permissions)\s*:|\baction_name\s*:\s*['"]/, hint: "entity meta is server-authored — the FE consumes the served meta endpoint; never hand-craft meta vocabulary (row/bulk/entity custom actions, filter presets, capability entries) in frontend code" },
  // Serialized content in `detail`/`message`/`extra` fields is a contract
  // violation: `detail` carries human text, structured payloads live in
  // `extra` as NATIVE objects (the body serializer owns the only encode).
  { id: "error-detail-stringify", pattern: /(?:detail|message|error_detail|extra)\s*[:=]\s*[^\n;]*\b(?:JSON\.stringify|extJsonStringify)|\b(?:new\s+\w*Error|sendRfcError|replyError)\s*\([^)\n]*\b(?:JSON\.stringify|extJsonStringify)/, hint: "never serialize into error detail/message/extra — detail is human text; structured payloads go in `extra` as native objects" },
  { id: "pg-import", pattern: /(?:from\s+["']pg["']|require\(\s*["']pg["']\s*\))/, hint: "driver access only via dal-pg" },
  { id: "pg-pool", pattern: /\bnew\s+Pool\s*\(/, hint: "pools are owned by the Dal gateway" },
  { id: "raw-query", pattern: /\.query\s*\(/, unless: /\bsvc(?:For\s*\([^()]*\))?\.query\s*\(|^\s*query\s*:/, hint: "raw SQL — use Repository/entity DSL (`svc.query`/`svcFor(…).query` IS the governed code-authored read door, never raw SQL)" },
  { id: "getPool", pattern: /\.getPool\s*\(\s*\)|\bgetPool\s*\(\s*\)/, hint: "use dal.* proxies (sanctioned: migration tooling only)" },
  { id: "withClient", pattern: /\bwithClient\b/, hint: "use dal.transaction(repo => …)" },
  { id: "upsert", pattern: /\.upsert(?:Many)?\s*\(/, hint: "upsert removed — find → add | update(version)" },
  { id: "new-repository", pattern: /\bnew\s+Repository\s*\(/, hint: "use dal.entityService()/dal.tableAuditPort()" },
  { id: "dal-construct", pattern: /\bnew\s+Dal\s*\(/, hint: "consumers never construct Dal — the gateway singleton is owned by initDal" },
  // `this.dal`/`this._dal` writes bypass the svc pipeline (hooks, actor
  // resolution, audit port, marker publish) — every DomainService write has
  // an owner: svc for the own entity, the owning service for foreign ones.
  // Raw-dal writes remain legal ONLY in dal-access seams (standalone
  // services without this.dal — registry/translations/oauth), which never
  // match this pattern anyway.
  { id: "dal-member-write", pattern: /(?:\bthis\._?dal!?|\bdal)\s*(?:\.|\[\s*['"])(?:add|update|delete|restore|hardDelete|truncate|addMany|updateMany|deleteMany|restoreMany|hardDeleteMany)\b/, hint: "entity writes go through this.svc (or the owning DomainService) — raw dal writes skip hooks/actor/audit/marker" },
  // `this.dal` is PRIVATE on DomainService — any member access on a
  // this-scoped dal field is off-surface: reads go through
  // this.svc.list (wire-safe) / this.svc.query (code-authored DSL),
  // writes through svc.*, cross-entity via this.svcFor. Compile fails on
  // DomainService subclasses anyway; this rule catches the same access
  // on self-declared dal fields elsewhere.
  { id: "dal-member-access", pattern: /\bthis\._?dal!?(?=\s*(?:\.|\[|;|,|\)|\s|$))/, hint: "this.dal is private — reads via this.svc.list/this.svc.query, writes via svc.*, cross-entity via this.svcFor" },
  { id: "dal-member-access", pattern: /\bthis\._?dal!?(?=\s*(?:\.|\[|;|,|\)|\s|$))/, hint: "this.dal is private — reads via this.svc.list/this.svc.query, writes via svc.*, cross-entity via this.svcFor" },
  { id: "pool-ping", pattern: /\b(?:client|pool|conn)\.ping\s*\(/, hint: "raw driver ping — use dal.serverVersion()" },
  { id: "column-flag-defaults", pattern: /\.(?:default_visible|sortable|filterable|searchable)\s*(?:!==|===)\s*false\b/, hint: "column flags are opt-out — read them via isColumnVisible/isColumnSortable/isColumnFilterable/isColumnSearchable (@primebrick/core)" },
  {
    id: "native-control",
    pattern: /<(input|select|textarea)\b/,
    hint: "raw HTML control — use the canonical wrappers (components/input/, ComboSelect, Textarea…)",
    allowPaths: /^lib\/components\/(input|input-group|textarea)\//,
  },
  // no-native-dialog — browser confirm()/alert()/prompt() are anatomy
  // violations: entity confirms go through the governed op invoker +
  // DeleteDialog-family, notices through pushNotification. The `[^)]`
  // after `(` requires an argument char — declarations `confirm() {}`
  // and local no-arg helper calls don't match; `foo.confirm(`, method
  // calls and identifier suffixes (confirmDelete) can't match via the
  // `(?<![\w$.])` lookbehind. `window.`/`globalThis.` prefixes caught
  // by the second alternative. NO_EXEMPT — fix the surface, don't hide it.
  {
    id: "no-native-dialog",
    pattern: /(?<![\w$.])(?<!function\s)(?:confirm|alert|prompt)\s*\([^)]|(?:\bwindow\.|\bglobalThis\.)(?:confirm|alert|prompt)\s*\([^)]/,
    hint: "native dialog call — entity confirms use the governed invoker (DeleteDialog/BulkDeleteDialog anatomy), notices use pushNotification; never window.confirm/alert/prompt",
  },
  // no-raw-dialog — the only legal dialog surface is `BorderedDialog`
  // (two families: animated top strip, `tone="soft"` security border). The
  // pattern bans surface-CREATING anatomy only: `Dialog.Root/Content/
  // Portal/Trigger/Overlay` member access, `AlertDialog*`, and
  // `DialogRoot/Content/Portal/Overlay/Trigger` named imports, plus `Dialog`
  // imported straight from the vendored bits-ui path (bypasses the ui
  // wrapper). `Dialog.(Close|Header|Title|Description|Footer)` are content
  // parts that render INSIDE a BorderedDialog — legal everywhere and
  // deliberately not matched. Designated owners (the vendored parts dir,
  // the bordered wrapper, the command-palette composite) are exempt by
  // path. NO_EXEMPT — the dialog surface is anatomy, not taste.
  {
    id: "no-raw-dialog",
    pattern: /\bDialog\.(?:Root|Content|Portal|Trigger|Overlay)\b|\bAlertDialog\b|\bDialog(?:Root|Content|Portal|Overlay|Trigger)\b|import\s*\{[^}\n]*\bDialog\b[^}\n]*\}\s*from\s*['"][^'"\n]*bits-ui/,
    hint: "raw dialog anatomy — the only legal dialog surface is BorderedDialog (top-strip family; tone=\"soft\" is the reserved security family). Dialog.Close/Header/Title/Description/Footer parts are legal inside it",
    allowPaths: /(?:^|\/)lib\/components\/(?:dialog|sheet)\/|(?:^|\/)(?:dialog-bordered|command-dialog)\.svelte$/,
  },
  // e2e-wait-budget — 5 seconds is the expectation budget for every wait
  // (docs/ai/e2e-browser-session.md "Determinism — evidence, not sleeps"):
  // a `timeout: N` numeric literal ≥5s in an e2e spec is a violation — even
  // at exactly 5s, because copy-pasted literals are the drift vector: bump
  // one and the budget is silently padded. WAIT_BUDGET_MS makes the correct
  // value the easy thing to copy. Sub-budget literals (<5s) are stricter
  // assertions and stay legal. `describe.configure`/`setTimeout` lines are
  // suite/test budgets (the total phase envelope, not a poll slot) and are
  // excluded by construction; `timeout: <variable>` is a named budget
  // declaration and slips the literal check by design. Declared long-poll
  // phases (e.g. AI model download/inference) live in
  // .devin/check-standards.json allowPaths — the reviewable declaration.
  {
    id: "e2e-wait-budget",
    pattern: /^(?![^\n]*\bconfigure\b)[^\n]*\btimeout\s*:\s*(?:\d{5,}|\d{2,}_\d{3}|\d_\d{3}_\d{3}|[5-9]_?\d{3})/,
    hint: "wait budget is 5s per step (docs/ai/e2e-browser-session.md — 'Determinism: evidence, not sleeps') — never write numeric literals ≥5s: use WAIT_BUDGET_MS from e2e/helpers/wait-budget so copy-paste propagates the right value; a wait needing more is a problem to diagnose, not to pad; declared long-poll phases live in .devin/check-standards.json allowPaths",
    appliesTo: /^e2e\//,
    alsoTests: true,
  },
];

// Config-gated rules — populated from `.devin/check-standards.json` (repo
// root); absent from the config = rule off entirely. Patterns are fixed;
// allowPaths/appliesTo come from the per-repo config.
const GATED_RULE_IDS = new Set<RuleId>([
  "no-console",
  "dal-access", "layer-repo-import", "raw-switch", "raw-divider", "button-variant-toolbar",
  "panel-layout", "panel-content-scroll", "panel-raw-label",
  "panel-control-id", "panel-select-dropdown", "panel-button-testid",
  "panel-switch", "panel-search-clearable", "panel-raw-input",
  "panel-footer-chrome", "panel-footer-start", "panel-footer-cta", "panel-toolbar-tools",
  "panel-chrome-class",
  "field-stock-chrome", "display-coerce",
  "i18n-entity-fallback", "page-scaffold-ownership", "icon-no-fallback",
  "e2e-wait-budget", "event-bus-ownership", "no-fnf-nats-publish",
  "findall-exposure", "no-raw-input-group",
]);
const GATED_LINE_RULES: Rule[] = [
  // no-console — diagnostics MUST flow through the logger (core floor or the
  // host logger built on it): raw console bypasses levels, formatting, trace
  // correlation and the host transport. Comment lines are masked by the
  // checker; the six primary methods cover the realistic surface.
  { id: "no-console", pattern: /(?<![\w$])console\.(?:log|info|warn|error|debug|trace)\s*\(/, hint: "raw console — route diagnostics through the logger (@primebrick/core floor or the host logger built on it): console bypasses levels, formatting, trace correlation and transport" },
  { id: "dal-access", pattern: /\b(?:initDal|getDal|resetDal)\s*\(|\bimport\s+(?:type\s+)?\{[^}]*\b(?:initDal|getDal|resetDal)\b/, hint: "data access via this.dal/this.svc (DomainService) — getDal()/initDal()/resetDal() only inside the declared allowlist" },
  // findall-exposure — a bare full-table read must NEVER chain onto an
  // HTTP route: route → service → dal.findAll is the legalized data breach
  // (RBAC is not enough — the response leaves the building). Legitimate
  // uses (boot config, infrastructure vocabularies, internal cascade /
  // NATS closed-circuit) are explicit allowPaths entries — adding one is a
  // deliberate, reviewable act. Export is the ONLY governed bulk channel.
  { id: "findall-exposure", pattern: /\.findAll\s*(?:<[^>\n]*>)?\s*\(/, hint: "full-table reads never chain to HTTP — whitelist only boot-config / infrastructure vocabularies / internal closed-circuit uses in allowPaths" },
  // Entity-domain events (`events.<svc>.<entity>.<uuid>`) are consumed
  // ONLY by job-handler via the durable ENTITY_EVENTS binding — a
  // service subscribing to another module's event subject IS knowing
  // another module's vocabulary. Cross-service reactions live as
  // job_triggers rows (data, JH-dispatched), never as code subscriptions.
  { id: "event-bus-ownership", pattern: /\b(?:subscribe\w*|filter_?[Ss]ubject)\s*[:(]?\s*["'`]events\./, hint: "entity-domain events are consumed ONLY by job-handler (durable ENTITY_EVENTS) — cross-service reactions are job_triggers rows, never direct subscriptions" },
  // no-fnf-nats-publish — the lossy core-NATS primitive is legitimate ONLY for
  // the governed ephemeral exceptions of the durability doctrine (presence
  // heartbeats, self-superseding lifecycle beats, invalidation hints whose
  // consumers re-pull truth on a TTL). Every sanctioned call site is a
  // reviewable allowPaths entry; everything else uses NatsClient.publish
  // (JetStream-durable by construction). The deterrent name is the point:
  // a new match means someone chose silent message loss — it must be a
  // deliberate, documented decision, never an accident.
  { id: "no-fnf-nats-publish", pattern: /\bpublishEphemeralLossy\s*\(/, hint: "fire-and-forget publish — silent message loss if the consumer is down; use NatsClient.publish (JetStream-durable) or justify the ephemeral exception in allowPaths" },
  { id: "layer-repo-import", pattern: /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'][^"']*[-_](?:dal|repo|repository)(?:\.js|\.ts)?["']/, hint: "transport/dispatch layers must call services — never import *-dal/*-repo modules" },
  // Single-line `import { …Switch… } from '@primebrick/ui'` — \b after
  // "Switch" never matches SwitchField. Multi-line import lists are caught
  // by checkRawSwitch (structural pass below), so no overlap.
  { id: "raw-switch", pattern: /import\s+(?:type\s+)?\{[^}]*\bSwitch\b[^}]*\}\s*from\s*["']@primebrick\/ui["']/, hint: "labelled booleans MUST use SwitchField (switch-first anatomy) — raw Switch is composite-internal only (allowPaths for sanctioned composites)" },
  // raw-divider — the canonical Divider component is the only legal divider.
  // Two signatures: raw <hr> elements, and divider-shaped flat elements — a
  // thin h-px/w-px line painted with a flat bg-border-family background.
  // Lookbehind excludes max-h-px/min-h-px; variant-prefixed classes still fire.
  // one entry only — config activation resolves ONE rule object per id, so
  // the two signatures share a single alternation pattern.
  { id: "raw-divider", pattern: /<hr[\s/>]|(?<![-\w])[hw]-px\b[^"'`]*\bbg-(?:sidebar-)?border\b|\bbg-(?:sidebar-)?border\b[^"'`]*(?<![-\w])[hw]-px\b/, hint: "illegal divider form — the only legal divider is the Divider component from @primebrick/ui; structural spines/interactive handles carry standards-exempt with reason" },
  { id: "button-variant-toolbar", pattern: /variant\s*=\s*\{?\s*["'`]soft["'`]/, hint: "toolbar action CTAs are solid variants only (default/destructive/warning; `outline` for secondary) — `soft` is reserved for Layout-1 in-card secondary CTAs" },
  // page-scaffold-ownership — the bordered rounded page-body container is
  // mounted ONCE by AppShell for every (app) page (remote chunks render
  // inside it too, never drawing it). Self-wrapping is an anatomy drift:
  // allowPaths = AppShell + pages pending conversion to the inherited wrap.
  { id: "page-scaffold-ownership", pattern: /<AppPageScaffold\b/, hint: "AppPageScaffold is mounted once by AppShell — pages never self-wrap; the bordered box is inherited chrome" },
  // icon-no-fallback — a field-mapped icon renders iff the mapped field
  // carries a value: absent data → absent element, never an invented
  // default icon. Catches `name={x ?? 'icon'}` on DynamicIcon AND
  // `*icon* = x ?? 'icon'` assignments; field-to-field chains and
  // `?? null`/`?? ''` type coercions stay legal.
  { id: "icon-no-fallback", pattern: /name\s*=\s*\{[^}]*(?:\?\?|\|\|)\s*['"`][a-z0-9_-]+|\b\w*[Ii]con\b\s*[:=]\s*[^;{=]*(?:\?\?|\|\|)\s*['"`][a-z0-9_-]+/, hint: "invented icon fallback — a mapped icon renders iff the field carries a value ({#if icon}<DynamicIcon name={icon}/>); absent data → absent element, never a default" },
  // ── sheet-panel anatomy rules (scope via appliesTo → */sheets/panels/) ──
  // panel-layout's finding comes from the structural pass in checkFile —
  // the never-match pattern keeps the line loop inert.
  { id: "panel-layout", pattern: /(?!)/, hint: "every sheet panel mounts <SheetPanelLayout> as its root anatomy (header/toolbar/content/footer)" },
  { id: "panel-content-scroll", pattern: /contentClass\s*=\s*["'{`][^"'`}]*\boverflow\b/, hint: "CONTENT is the only scrollable region — SheetPanelLayout owns overflow; contentClass carries padding/spacing only" },
  { id: "panel-raw-label", pattern: /<(?:label|Label)[\s/>]/, hint: "field labels come from PrimeField/FormField — a raw <label> or the bare <Label> component bypasses the icon/help/id contract" },
  { id: "panel-control-id", pattern: /\{#snippet\s+control\(\s*\)\}/, hint: "the control snippet MUST destructure { id } and apply it to the control — the label for/id pair is structural, not optional" },
  { id: "panel-select-dropdown", pattern: /\bDropdownMenuCheckboxItem\b|closeOnSelect\s*=/, hint: "select anatomy goes through the dispatcher/ComboSelect — hand-built dropdown selects are the duplicated-filter drift" },
  // panel-button-testid — findings come from the structural pass: the
  // attribute block may span lines and carry `=>` inside handlers, which
  // a `[^>]*` line pattern cannot see past. Never-match keeps it inert here.
  { id: "panel-button-testid", pattern: /(?!)/, hint: "interactive controls carry data-testid (<scope>-<purpose>, kebab-case) — E2E locators are brittle-on-purpose by convention" },
  // Panel-scoped stricter rules — inside a sheet panel there is NO
  // sanctioned raw Switch / no opt-out of the eraser affordance: the
  // raw-switch allowPaths must never extend into panels (FiltersPanel's
  // AND/OR Switch escaped exactly that way), and SearchInput's eraser is
  // the shared trailing-CTA anatomy, not a per-panel choice.
  { id: "panel-switch", pattern: /<Switch[\s>/]/, hint: "binary/mode toggles inside panels are ButtonGroup segmented (mode buttons, aria-pressed) — raw Switch has no sanctioned use in sheet-panel anatomy" },
  { id: "panel-search-clearable", pattern: /clearable\s*=\s*[{("'`]?false/, hint: "the eraser affordance is structural (disabled when empty) — a panel must not opt out of it" },
  // bare <Input> in a panel is the primitive without the contract —
  // TextInput (fields) and SearchInput (searches) both OWN the eraser +
  // trailing-CTA anatomy; raw Input is for inside-component use only.
  { id: "panel-raw-input", pattern: /<Input[\s/>]/, hint: "panel text inputs MUST be TextInput (fields) or SearchInput (searches) — the eraser affordance is structural and component-owned; bare <Input> is composite-internal only" },
  // panel-footer-chrome / panel-toolbar-tools — findings come from the
  // structural pass in checkFile (snippet-range aware). Never-match keeps
  // them inert as line rules: the FOOT contract is "content through
  // <SheetPanelFooter>" and tools belong inside {#snippet toolbar}.
  { id: "panel-footer-chrome", pattern: /(?!)/, hint: "panel FOOT content goes through <SheetPanelFooter> — right-aligned natural-width CTAs on the layout-owned muted strip (w-full/p-3 wrapper footers are the old pattern)" },
  { id: "panel-footer-start", pattern: /(?!)/, hint: "SheetPanelFooter {#snippet start} carries legend/meta content only (status badges, KeyboardHints, meta text) — interactive controls (button/Button/link) are CTAs and live in the right-aligned default group" },
  { id: "panel-footer-cta", pattern: /(?!)/, hint: "the SheetPanelFooter default group carries CTAs only (buttons/links) — a bare Badge or status text is legend/meta content and lives in {#snippet start}" },
  { id: "panel-toolbar-tools", pattern: /(?!)/, hint: "tools live inside {#snippet toolbar} (mode/connector ButtonGroup, SearchInput) — a tool in CONTENT lands under the toolbar border-b and reads as a second header" },
  // panel-chrome-class — findings come from the structural pass: a stock
  // component's opening tag + its class attribute may span lines, so the
  // line loop cannot see them together. Never-match keeps it inert here.
  { id: "panel-chrome-class", pattern: /(?!)/, hint: "stock component chrome is the contract — class= carries LAYOUT only (min-w-0/w-full/grow/shrink/self/margins/position); height, font size/weight, padding, radius and shadows are component-owned" },
  // Stock vendored-kit color tokens have no sanctioned use in field chrome:
  // fills are bg-background / bg-transparent / bg-muted and the focus border
  // comes from the variant chrome (foreground/50 ghost, primary-gradient
  // field). `bg-input` produced the sky-tinted search-input background;
  // `border-ring` produced the blue focus border beside neutral ghost rings.
  { id: "field-stock-chrome", pattern: /\bbg-input\b|\bborder-ring\b/, hint: "stock vendored-kit tokens — field chrome is bg-background/bg-transparent + foreground/* or border-primary-gradient + ring-ring/50 (input-anatomy); never the kit's tinted fill / blue focus border" },
  { id: "i18n-entity-fallback", pattern: /\$t\([^)]*\|\|/, hint: "no entity-specific i18n fallback inside shared entity-list code — label_key resolves or the raw key shows" },
  // display-coerce — .svelte-only syntactic approximation: markup has no
  // type coverage in the typed pass (check-stringify.ts scans .ts), and
  // record/index access in templates is dominantly wire data. In .ts the
  // typed pass owns the precise eslint `no-base-to-string` semantics —
  // String() stays legal on typed values (docs/ai/display-coercion.md).
  { id: "display-coerce", pattern: /\bString\s*\(\s*[A-Za-z_$][\w$?!]*\s*[.[(]/, appliesTo: /\.svelte$/, hint: "member/call/index coercion — String(x) silently renders \"[object Object]\"/\"null\" on wire objects; display coercion goes through toDisplayString (@primebrick/ui) — docs/ai/display-coercion.md" },
  { id: "display-coerce", pattern: /\$\{(?!toDisplayString)[^}]*\[[^\]]+\]/, appliesTo: /\.svelte$/, hint: "index-access interpolation — record values render via toDisplayString, never raw ${x[y]} — docs/ai/display-coercion.md" },
  // no-raw-input-group — born from the wave-B3 user verdict (ordine verbatim
  // 2027-01-02: "anche una check degli standard per fare in modo che non farai
  // mai più il cazzo che c'hai voglia"): the explorer rename dialog hand-rolled
  // its input chrome (InputGroup composed ad hoc in a consumer dialog, bare
  // span for a label, zero padding — PrimeField/FormField bypassed). InputGroup
  // composition is PRIMITIVES-LAYER machinery (url-input/phone-input/
  // filename-input/search-input family in lib/components/ui/ or the ui
  // library itself): consumer surfaces never compose it — they consume the
  // governed composites inside the canonical field wrappers (PrimeField/
  // FormField). When no composite fits, the composition becomes a new
  // primitive in lib/components/ui/ — a deliberate, reviewable act — never
  // an ad-hoc consumer inline. allowPaths declares the primitives layer.
  { id: "no-raw-input-group", allowPaths: /(?:^|\/)lib\/components\/ui\//, pattern: /\bInputGroup\.(?:Root|Input|Addon|Button|Text)\b/, hint: "input-group composition is primitives-layer machinery — consumers use the canonical composites (TextInput/SearchInput/url-input/phone-input/filename-input family) wrapped in PrimeField/FormField; a missing composite becomes a new primitive in lib/components/ui/, never ad-hoc consumer anatomy" },
];

interface StandardsConfig {
  rules?: Record<string, { allowPaths?: string[]; appliesTo?: string[] } | true>;
  /**
   * Allowed first-segment i18n namespaces for `*_key` literals
   * (`label_key: "job.jobs.nav"` → `job`). Presence activates the
   * `i18n-key-ns` rule. Per the namespace contract: a US module declares
   * `["app", "{own-code}"]` — `system`/`custom`/foreign namespaces are
   * never declarable by module code (see i18n-namespace-segregation).
   */
  i18n_namespaces?: string[];
  /**
   * db-meta/patches filenames exempt from `i18n-sql-ns` — shipped patches
   * that predate the namespace boundary can never be edited, so they are
   * grandfathered by name. New patches must comply.
   */
  i18n_sql_exempt?: string[];
  /**
   * db-meta/patches filenames exempt from `i18n-sql-key-ref` — shipped
   * patches whose `*_key`/tooltip-family references predate the namespace
   * boundary can never be edited, so they are grandfathered by name; a
   * corrective patch remedies their data instead. New patches must comply.
   */
  i18n_key_ref_exempt?: string[];
  /**
   * db-meta/patches filenames exempt from `i18n-language-literal` — shipped
   * patches that predate the language vocabulary can never be edited, so
   * they are grandfathered by name; a corrective patch remedies their data
   * instead. New patches must comply.
   */
  i18n_lang_exempt?: string[];
  /**
   * db-meta/patches filenames exempt from `seed-audit-trail` — shipped
   * seed patches that predate the audit-trail rule can never be edited;
   * a backfill patch remedies their data instead. New patches must comply
   * (or carry `-- pb:no-audit-trail`).
   */
  seed_audit_exempt?: string[];
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Exact relative paths → `^(?:a/b/c.ts|…)$`. */
function exactPathsRegex(paths: string[] | undefined): RegExp | undefined {
  if (!paths?.length) return undefined;
  return new RegExp(`^(?:${paths.map(escapeRe).join("|")})$`);
}

/** Path prefixes → `^(?:controllers/|modules/mcp/)`. */
function prefixRegex(paths: string[] | undefined): RegExp | undefined {
  if (!paths?.length) return undefined;
  return new RegExp(`^(?:${paths.map(escapeRe).join("|")})`);
}

function loadStandardsConfig(): StandardsConfig {
  const p = join(process.cwd(), ".devin", "check-standards.json");
  try {
    return JSON.parse(readFileSync(p, "utf8")) as StandardsConfig;
  } catch {
    return {};
  }
}

// ── entity-nullable-explicit ────────────────────────────────────────────────
// Structural rule: track class scopes by brace depth; a class is an entity
// when its decorator block (immediately above) contains @Entity. Inside it,
// `prop?:` or `prop: … | null` requires `nullable:` in the @Column options or
// a decorator that implies nullability. Decorators in this codebase are
// single-line; the block above a property is collected via @/comment prefix.
const CLASS_DECL = /^\s*(?:export\s+)?(?:abstract\s+)?class\s+\w+/;
const ENTITY_PROP_OPTIONAL =
  /^\s*(?:(?:public|private|protected|readonly|declare|static)\s+)*([A-Za-z_]\w*)\s*([?!])?\s*:\s*(.+?);?\s*(?:\/\/.*)?$/;
const NULL_UNION = /\|\s*null\b/;
// `@Calculated` props are SQL projections, not physical columns: `?` means
// "may be absent on non-read paths" — presence is never guaranteed — so the
// optional marker is legal without `nullable:true`; NULL-valued results are
// declared via @Calculated(expr, { nullable:true }) for the meta channel.
const NULLABLE_IMPLYING_DECORATOR = /@(?:DeletableField|CloneField|IsNotColumn|Calculated)\b/;

function decoratorBlockAbove(lines: string[], i: number): string {
  let block = "";
  // Decorator calls may span lines (`@Calculated(\n  expr,\n  { opts }\n)`):
  // walk up while a decorator-prefix line OR inside an unclosed call —
  // `)` increments the reverse paren depth, `(` decrements it; the `@` head
  // line that balances the depth is itself a prefix line, so collection
  // continues naturally above it (doc comments, stacked decorators).
  let closeDepth = 0;
  for (let j = i - 1; j >= 0; j--) {
    const line = lines[j];
    for (const ch of line) {
      if (ch === ")") closeDepth++;
      if (ch === "(") closeDepth--;
    }
    if (closeDepth > 0 || /^\s*(?:@|\/\/|\/\*|\*)/.test(line)) {
      block = line + "\n" + block;
      continue;
    }
    break;
  }
  return block;
}

type ClassScope = { depth: number; entity: boolean; pending: boolean };

/** Pop closed class scopes; a `pending` scope is a multi-line class
 *  declaration (`class X` … `extends Y` … `{`) whose `{` hasn't arrived
 *  yet — it must NOT pop on the next line (depth still ≤ entry depth). */
function popClosedScopes(stack: ClassScope[], depth: number, line: string): void {
  while (stack.length && !stack[stack.length - 1].pending && depth <= stack[stack.length - 1].depth)
    stack.pop();
  const top = stack[stack.length - 1];
  if (top?.pending) {
    if (line.includes("{")) top.pending = false;
    else if (line.includes(";")) stack.pop(); // `declare class X;` — no body
  }
}

function checkEntityNullableExplicit(
  lines: string[],
  rel: string,
  isExempted: (exempt: { rules: Set<string>; hasReason: boolean } | null, id: string) => boolean,
  exemptAt: (i: number) => { rules: Set<string>; hasReason: boolean } | null,
): Violation[] {
  const out: Violation[] = [];
  const stack: ClassScope[] = [];
  let depth = 0;
  const inEntity = () => stack.some((s) => s.entity);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    popClosedScopes(stack, depth, line);

    if (CLASS_DECL.test(line)) {
      const startDepth = depth;
      for (const ch of line) {
        if (ch === "{") depth++;
        if (ch === "}") depth--;
      }
      stack.push({
        depth: startDepth,
        entity: /@Entity\b/.test(decoratorBlockAbove(lines, i)),
        pending: !line.includes("{"),
      });
      continue;
    }

    if (inEntity()) {
      const m = line.match(ENTITY_PROP_OPTIONAL);
      if (m) {
        const nullableDecl = m[2] === "?" || NULL_UNION.test(m[3]);
        const block = decoratorBlockAbove(lines, i);
        const hasTrue = /nullable\s*:\s*true\b/.test(block) || NULLABLE_IMPLYING_DECORATOR.test(block);
        const hasFalse = /nullable\s*:\s*false\b/.test(block);
        const bad =
          (nullableDecl && !hasTrue) ||                    // `?`/`| null` must declare nullable:true
          (!nullableDecl && hasTrue && !hasFalse);          // non-optional must NOT declare nullable:true
        if (bad) {
          // exemption may sit on the prop line or anywhere in the decorator block
          const exempt =
            exemptAt(i) ??
            block
              .split("\n")
              .map((l) => parseExempt(l))
              .find(Boolean) ??
            null;
          if (!isExempted(exempt, "entity-nullable-explicit")) {
            out.push({
              file: rel,
              line: i + 1,
              rule: "entity-nullable-explicit",
              text: line.trim(),
              hint: nullableDecl
                ? "optional/null-union entity prop needs @Column({ nullable: true }) or @DeletableField/@CloneField"
                : "non-optional entity prop must not declare nullable: true — drop it or make the prop optional",
            });
          }
        }
      }
    }

    for (const ch of line) {
      if (ch === "{") depth++;
      if (ch === "}") depth--;
    }
  }
  return out;
}

// ── entity-type-declared ────────────────────────────────────────────────
// Structural rule (same class-scope walker as entity-nullable-explicit): a
// column prop whose annotation maps to NON-text pg storage must carry a
// runtime-visible type declaration — `jsType:`/`pgType:` in the column
// decorator options, a semantic-pin decorator (audit/deletable/
// synchronizable pin their storage by contract), or a non-manual @Key
// (identity keys pin int8). The annotation is erased at transpile so a
// prop without declaration silently resolves `pg_type:"text"` at runtime.
// Exempt: @IsNotColumn/@Calculated (no physical column), `string`/
// string-literal-union annotations (text IS their storage), and unknown
// named aliases (could be string unions — unresolvable structurally).
const TYPE_DECL_OPTION = /\b(?:jsType|pgType)\s*:/;
const SEMANTIC_PIN_DECORATOR = /@(?:AuditableField|DeletableField|SynchronizableField)\b/;
const NON_COLUMN_DECORATOR = /@(?:IsNotColumn)\b/;
// `@Calculated` counts as a column decorator for entity-type-declared: the
// annotation is erased identically, and `@Calculated(expr, { pgType })` is
// its runtime declaration channel.
const COLUMN_DECORATOR = /@(?:Column|Key|Unique|Index|ForeignKey|PartitionField|CloneField|Calculated)\b/;
const KEY_IDENTITY_DECORATOR = /@Key\b/;
const KEY_MANUAL_GENERATED = /generated\s*:\s*["']manual["']/;
// Annotations that statically map to non-text storage — mirrors
// pgTypeFromAnnotation. `number` is included (float8 inference; int4
// columns must declare pgType). Named aliases are deliberately absent.
const NON_TEXT_ANNOTATION =
  /^(?:Date|bigint|BigInt|number|Number|boolean|Boolean|UUID|Decimal|Vector|ISODate|ISOTime|unknown|any|object|Record|Uint8Array|Buffer)$/;
const JSTYPE_DECLARED = /\bjsType\s*:\s*["']([^"']+)["']/;
// `jsType: SomeClass` — a class-ctor declaration (jsonb instance revival),
// as opposed to a builtin codec string literal above.
const JSTYPE_CTOR_DECLARED = /\bjsType\s*:\s*([A-Z][A-Za-z0-9_]*)\b/;
// PascalCase named annotation (`ExecutionConfig`, `RuleFilter[]`) — a class
// or type-alias whose name is erased at transpile, so it needs a runtime
// declaration (`jsType:<ctor>` for a class prop, `pgType` for an alias).
const NAMED_ANNOTATION = /^([A-Z][A-Za-z0-9_]*)(\[\])?$/;
// `export type X = "a" | "b"` — a string-literal union alias: text storage
// is already correct, no runtime declaration needed.
const STRING_UNION_TYPE_DECL = /(?:export\s+)?type\s+([A-Z][A-Za-z0-9_]*)\s*=\s*["'`]/;
// The only valid jsType per annotation — a `Date` prop can only say
// "instant", a `bigint` prop only "bigint", etc. Annotations without a
// codec (UUID/boolean/number/json/arrays) take NO jsType: they declare
// the physical type via pgType instead.
const JSTYPE_FOR_ANNOTATION: Record<string, string> = {
  Date: "instant",
  Decimal: "decimal",
  Vector: "vector",
  bigint: "bigint",
  BigInt: "bigint",
};

/** The jsType the annotation REQUIRES, or null when none exists. */
function expectedJsTypeFor(typeText: string): string | null {
  const tokens = typeText
    .replace(/;\s*$/, "")
    .split("|")
    .map((t) => t.trim())
    .filter((t) => t !== "null" && t !== "undefined" && t !== "");
  for (const t of tokens) {
    if (t.endsWith("[]") || t.includes("<") || t.startsWith("{")) continue;
    const j = JSTYPE_FOR_ANNOTATION[t];
    if (j) return j;
  }
  return null;
}

/** First annotation token that maps to non-text storage, or null when the
 *  prop's annotation is text-compatible/unresolvable (no flag needed). */
function nonTextAnnotationToken(typeText: string): string | null {
  const tokens = typeText
    .replace(/;\s*$/, "")
    .split("|")
    .map((t) => t.trim())
    .filter((t) => t !== "null" && t !== "undefined" && t !== "");
  for (const t of tokens) {
    if (t.endsWith("[]") || t.startsWith("Array<")) return t;
    if (t.startsWith("Record<") || t.startsWith("{")) return t;
    if (NON_TEXT_ANNOTATION.test(t)) return t;
  }
  return null;
}

function checkEntityTypeDeclared(
  lines: string[],
  rel: string,
  isExempted: (exempt: { rules: Set<string>; hasReason: boolean } | null, id: string) => boolean,
  exemptAt: (i: number) => { rules: Set<string>; hasReason: boolean } | null,
): Violation[] {
  const out: Violation[] = [];
  const stack: ClassScope[] = [];
  let depth = 0;
  const inEntity = () => stack.some((s) => s.entity);
  const stringUnionNames = new Set(
    lines.map((l) => l.match(STRING_UNION_TYPE_DECL)?.[1]).filter((n): n is string => n !== undefined),
  );

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    popClosedScopes(stack, depth, line);

    if (CLASS_DECL.test(line)) {
      const startDepth = depth;
      for (const ch of line) {
        if (ch === "{") depth++;
        if (ch === "}") depth--;
      }
      stack.push({
        depth: startDepth,
        entity: /@Entity\b/.test(decoratorBlockAbove(lines, i)),
        pending: !line.includes("{"),
      });
      continue;
    }

    if (inEntity()) {
      const m = line.match(ENTITY_PROP_OPTIONAL);
      if (!m) {
        // not a prop line
      } else {
        const block = decoratorBlockAbove(lines, i);
        if (COLUMN_DECORATOR.test(block) && !NON_COLUMN_DECORATOR.test(block)) {
          const annotation = m[3].replace(/;\s*$/, "").trim();
          const declaredJs = block.match(JSTYPE_DECLARED)?.[1];
          const declaredJsCtor = block.match(JSTYPE_CTOR_DECLARED)?.[1];
          const expectedJs = expectedJsTypeFor(m[3]);
          const offending = nonTextAnnotationToken(m[3]);
          const namedAnn = annotation.match(NAMED_ANNOTATION);
          let hint: string | null = null;
          if (declaredJs !== undefined) {
            // A declared jsType must MATCH the annotation — `Date` takes
            // only "instant", `bigint` only "bigint", and annotations
            // without a codec (UUID/boolean/number/json/arrays) take NO
            // jsType at all: they declare storage via pgType.
            if (declaredJs !== expectedJs) {
              hint =
                expectedJs === null
                  ? `jsType:"${declaredJs}" has no meaning for "${annotation}" — jsType exists only for instant/decimal/vector/bigint props; declare the physical type with pgType`
                  : `jsType:"${declaredJs}" contradicts the annotation — "${annotation}" props take jsType:"${expectedJs}"`;
            }
          } else if (declaredJsCtor !== undefined) {
            // `jsType: <Ctor>` is valid only on a named class annotation and
            // must name the SAME class — a mismatched ctor revives the wrong
            // type on every hydration.
            const annName = namedAnn?.[1];
            if (!annName || stringUnionNames.has(annName)) {
              hint = `jsType:${declaredJsCtor} has no meaning for "${annotation}" — a class-ctor jsType belongs on a class-typed prop; declare the physical type with pgType`;
            } else if (declaredJsCtor !== annName) {
              hint = `jsType:${declaredJsCtor} contradicts the annotation — "${annotation}" props take jsType:${annName}`;
            }
          } else if (offending !== null) {
            // A non-manual @Key pins int8 — it covers `bigint` annotations
            // only; any other non-string annotation on a key still needs
            // an explicit pgType (the pin would force int8 over e.g. uuid).
            const keyCovers =
              KEY_IDENTITY_DECORATOR.test(block) &&
              !KEY_MANUAL_GENERATED.test(block) &&
              /^(?:bigint|BigInt)$/.test(offending);
            if (!keyCovers && !TYPE_DECL_OPTION.test(block) && !SEMANTIC_PIN_DECORATOR.test(block)) {
              hint = `"${offending}" column prop needs a runtime type declaration — @Column({ jsType }) or explicit pgType — the annotation is erased at transpile and the column silently resolves "text"`;
            }
          } else if (
            namedAnn &&
            !stringUnionNames.has(namedAnn[1]) &&
            !TYPE_DECL_OPTION.test(block) &&
            !SEMANTIC_PIN_DECORATOR.test(block) &&
            !KEY_IDENTITY_DECORATOR.test(block)
          ) {
            // A named (class/type-alias) annotation is erased at transpile
            // just like `boolean` — without a declaration the column
            // resolves "text". `jsType:<ctor>` declares a class prop
            // (instance revival, jsonb storage); `pgType` declares an
            // alias/Record prop (plain object). String-literal union
            // aliases are exempt: text is already the honest storage.
            hint = `"${annotation}" column prop needs a runtime type declaration — @Column({ jsType: ${namedAnn[1]} }) for a class prop, or explicit pgType — the annotation is erased at transpile and the column silently resolves "text"`;
          }
          if (hint) {
            const exempt =
              exemptAt(i) ??
              block
                .split("\n")
                .map((l) => parseExempt(l))
                .find(Boolean) ??
              null;
            if (!isExempted(exempt, "entity-type-declared")) {
              out.push({
                file: rel,
                line: i + 1,
                rule: "entity-type-declared",
                text: line.trim(),
                hint,
              });
            }
          }
        }
      }
    }

    for (const ch of line) {
      if (ch === "{") depth++;
      if (ch === "}") depth--;
    }
  }
  return out;
}

// ── schema-honest-format ────────────────────────────────────────────────
// Static mirror of the enrollment-time `schemaHonestyIssue` gate (core is
// the authority — this catches the drift BEFORE boot, so the dishonest
// schema never even compiles into a build that could register it). ERROR
// level: any violation fails the check.
// A property literal `name: { type: "string" … }` — or `type:"array"` with
// `{type:"string"}` items — whose NAME implies a data shape (`*_at`,
// `*_by`, uuid/email/phone/url/locale-shaped — the core
// `HONEST_FORMAT_HINTS` matrix) must declare it inside the literal:
// `format:`/`x_semantic:`/`enum:`/`const:`/`pattern:`. Zod-authored
// schemas (`z.string().email()` → `z.toJSONSchema`) carry no `type:"string"`
// text and are covered by the runtime gate, so they are unaffected here.
const HONEST_PROP_OPEN = /["']?([a-zA-Z_]\w*)["']?\s*:\s*\{/g;
const HONEST_MARKERS = /\b(?:format|x_semantic|enum|const|pattern)\s*:/;

function checkSchemaHonesty(
  lines: string[],
  rel: string,
  isExempted: (exempt: { rules: Set<string>; hasReason: boolean } | null, id: string) => boolean,
  exemptAt: (i: number) => { rules: Set<string>; hasReason: boolean } | null,
): Violation[] {
  const out: Violation[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isCommentOnly(line)) continue;
    HONEST_PROP_OPEN.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = HONEST_PROP_OPEN.exec(line))) {
      const field = m[1]!;
      const hint = HONEST_FORMAT_HINTS.find((h) => h.re.test(field));
      if (!hint) continue;
      // Collect the object literal — balance braces from the `{` ending m[0].
      const startCol = m.index + m[0].length - 1;
      let depth = 0;
      let text = "";
      let j = i;
      scan: for (; j < lines.length; j++) {
        const seg = j === i ? line.slice(startCol) : lines[j];
        for (const ch of seg) {
          text += ch;
          if (ch === "{") depth++;
          else if (ch === "}") depth--;
          // mid-line close matters: trailing braces on the same line
          // overshoot depth to negative when counted line-whole, the
          // scan runs to EOF and the violation report is lost.
          if (depth === 0) break scan;
        }
        text += "\n";
        if (j - i > 80) break; // runaway guard — malformed source
      }
      // A string leaf is dishonest: the prop itself string-typed, or an
      // `array` whose items are strings and carry no marker either.
      const stringLeaf = /type\s*:\s*["']string["']/.test(text);
      const arrayOfStrings =
        /type\s*:\s*["']array["']/.test(text) &&
        /items\s*:\s*\{[^}]*type\s*:\s*["']string["']/.test(text);
      if (!stringLeaf && !arrayOfStrings) continue;
      if (HONEST_MARKERS.test(text)) continue;
      const exempt = exemptAt(i) ?? exemptAt(j);
      if (isExempted(exempt, "schema-honest-format")) continue;
      out.push({
        file: rel,
        line: i + 1,
        rule: "schema-honest-format",
        text: line.trim(),
        hint: `"${field}" looks like a ${hint.why} value — declare format:"${hint.formats.join("|")}" on it (enrollment rejects a bare string)`,
      });
      break; // one finding per line keeps output readable
    }
  }
  return out;
}

// ── raw-switch ──────────────────────────────────────────────────────────
// Multi-line `import { …Switch… } from '@primebrick/ui'` — the line-rule
// above catches single-line imports; this pass tracks import blocks whose
// `}` and `from` land on later lines, buffers the `Switch` specifier lines,
// and flags them only if the resolved package is @primebrick/ui.
const RAW_SWITCH_IMPORT_OPEN = /^\s*import\s+(?:type\s+)?\{/;
const RAW_SWITCH_FROM = /\}\s*from\s*["']([^"']+)["']/;

function checkRawSwitch(
  lines: string[],
  rel: string,
  isExempted: (exempt: { rules: Set<string>; hasReason: boolean } | null, id: string) => boolean,
  exemptAt: (i: number) => { rules: Set<string>; hasReason: boolean } | null,
): Violation[] {
  const out: Violation[] = [];
  let collecting = false;
  let switchLines: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isCommentOnly(line)) continue;
    if (!collecting) {
      if (!RAW_SWITCH_IMPORT_OPEN.test(line)) continue;
      if (RAW_SWITCH_FROM.test(line)) continue; // single-line — the line rule owns it
      collecting = true;
      continue;
    }
    const to = line.match(RAW_SWITCH_FROM);
    if (to) {
      if (to[1] === "@primebrick/ui") {
        for (const ln of switchLines) {
          const exempt = exemptAt(ln) ?? exemptAt(ln - 1);
          if (isExempted(exempt, "raw-switch")) continue;
          out.push({
            file: rel,
            line: ln + 1,
            rule: "raw-switch",
            text: lines[ln]?.trim() ?? "",
            hint: "labelled booleans MUST use SwitchField (switch-first anatomy) — raw Switch is composite-internal only (allowPaths for sanctioned composites)",
          });
        }
      }
      collecting = false;
      switchLines = [];
      continue;
    }
    if (/\bSwitch\b/.test(line)) switchLines.push(i);
    if (/;/.test(line)) { collecting = false; switchLines = []; } // runaway guard — malformed import
  }
  return out;
}

// SQL shapes inside quoted strings — UPPERCASE keywords only (project SQL
// style), so UI text like "Update an existing entity" does not fire.
const STRING_RE = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g;
const SQL_SHAPES =
  /\bINSERT\s+INTO\b|\bDELETE\s+FROM\b|\bTRUNCATE\s+(?:TABLE\s+)?\w|\bUPDATE\s+\w+\s+SET\b|\bSELECT\b.{0,300}?\bFROM\b|\bALTER\s+TABLE\b|\bCREATE\s+TABLE\b|\bDROP\s+TABLE\b|\bBEGIN\b\s*;?|\bCOMMIT\b\s*;?|\bROLLBACK\b\s*;?/;

const CONSUMER_RULES = new Set<RuleId>([
  "ext-json", "pg-import", "pg-pool", "raw-query", "raw-sql",
  "getPool", "withClient", "upsert", "new-repository", "pool-ping",
  "dal-construct", "dal-member-write", "dal-member-access",
  "entity-nullable-explicit", "nav-decl-access", "column-flag-defaults",
  "schema-honest-format", "entity-type-declared",
]);

/**
 * Governance rules `standards-exempt`/`standards-exempt-file`/`all` can
 * NEVER suppress — a self-granted exemption is the drift vector these
 * rules exist to close. Exemptions for them live ONLY in
 * `.devin/check-standards.json` `allowPaths`, where they are reviewable
 * diffs; an inline exemption targeting one is itself a violation
 * (`exempt-governance`).
 */
const NO_EXEMPT_RULES = new Set<RuleId>([
  "dal-access", "dal-construct", "dal-member-write", "dal-member-access", "pg-import", "pg-pool",
  "raw-query", "raw-sql", "new-repository", "withClient", "pool-ping", "upsert",
  "no-native-dialog", "no-raw-dialog", "ext-json", "e2e-wait-budget",
  "no-handcrafted-entity-meta",
]);
const LIB_RULES = new Set<RuleId>(["ext-json", "entity-nullable-explicit", "column-flag-defaults", "native-control", "no-native-dialog", "no-raw-dialog"]);
// `fe` — browser SPA: no server-side contracts apply; `no-native-dialog`
// is the one always-on base rule (native confirm/alert/prompt are anatomy
// violations in browser code); `ext-json` is always-on too (extJson* is the
// only sanctioned codec — raw JSON.* and argument-less .json() reads are
// wire corruption / bigint-loss vectors). Other gated rules activate via
// .devin/check-standards.json.
const FE_RULES = new Set<RuleId>(["no-native-dialog", "no-raw-dialog", "ext-json", "e2e-wait-budget", "no-handcrafted-entity-meta"]);
/** Rules that scan test files even without --tests (alsoTests flag). */
const ALSO_TESTS_RULES = new Set<RuleId>(LINE_RULES.filter((r) => r.alsoTests).map((r) => r.id));

interface Violation {
  file: string;
  line: number;
  rule: RuleId | "exempt-no-reason" | "suppress-no-reason";
  text: string;
  hint: string;
}

function isCommentOnly(line: string): boolean {
  const t = line.trim();
  return t.startsWith("//") || t.startsWith("*") || t.startsWith("/*");
}

// commentLineMask — marks every line that lives entirely inside a comment,
// so markup-scanning passes never see comment bodies (the classic false
// positive: a `<!--` note mentioning `<button>` read as a real control).
// Covers `//`, `/*…*/` script comments AND `<!--…-->` markup comments,
// including multi-line blocks; single-line `isCommentOnly` stays for the
// line-rule loop (script-side scanning).
function commentLineMask(lines: string[]): boolean[] {
  const mask = new Array<boolean>(lines.length).fill(false);
  let inBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (inBlock) {
      mask[i] = true;
      if (t.includes("-->") || t.includes("*/")) inBlock = false;
      continue;
    }
    if (t.startsWith("<!--")) {
      mask[i] = true;
      if (!t.includes("-->")) inBlock = true;
      continue;
    }
    if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) {
      mask[i] = true;
      if (t.startsWith("/*") && !t.includes("*/")) inBlock = true;
    }
  }
  return mask;
}

function parseExempt(line: string | undefined, fileLevel = false): { rules: Set<string>; hasReason: boolean } | null {
  if (line == null) return null;
  // Rule ids contain hyphens (ext-json) — the reason separator must be the
  // em-dash surrounded by spaces: `// standards-exempt: <ids> — <reason>`.
  const tag = fileLevel ? "standards-exempt-file:" : "standards-exempt:";
  // svelte markup cannot carry `//` comments — the HTML-comment form
  // `<!-- standards-exempt: <ids> — <reason> -->` is the same tag.
  // trailing `\s*` before `$` — repo files are CRLF and `split("\n")` leaves
  // `\r` on every line; an unanchored-tail regex must still reach end-of-line.
  const m = line.match(new RegExp(`(?:\\/\\/|<!--)\\s*${tag.replace(":", "\\:")}\\s*([\\w,\\s-]+?)\\s+—\\s*(.+?)(?:\\s*-->)?\\s*$`));
  if (!m) {
    if (line.includes(tag)) return { rules: new Set(["__invalid__"]), hasReason: false };
    return null;
  }
  const rules = new Set(m[1].split(",").map((s) => s.trim()));
  return { rules, hasReason: m[2].trim().length >= 8 };
}

// suppress-no-reason — always-on meta hygiene for every profile: a
// linter/compiler suppression with no reason is a hidden drift vector (a
// bare `{@html}` disable once masked a missing DOMPurify step; bare
// state_referenced_locally ignores hid snapshot intent that untrack() now
// expresses). The main rule loop skips comment-only lines, but suppression
// TAGS live inside comments — this pass scans every line.
const SUPPRESS_TAG = /eslint-disable|svelte-ignore|@ts-ignore|@ts-expect-error|@ts-nocheck/;
// ` -- ` (space-dash-dash-space) + non-space AFTER the tag — eslint's own
// rule/comment separator. The `-->` of an HTML-comment close cannot match
// (no whitespace after the dashes); the `<!--` opener cannot either (it
// precedes the tag — the lazy `.*?` only consumes forward).
const SUPPRESS_TAIL = /(?:eslint-disable|svelte-ignore|@ts-ignore|@ts-expect-error|@ts-nocheck).*?\s--\s+\S/;

/** Adjacent non-suppression comment line = the documented prose form.
 *  `commentMask` (not a line-prefix test) identifies comment lines — a
 *  multi-line HTML/block explanation ENDS the line above the tag, so its
 *  last line never starts with a comment marker. */
function suppressExplained(lines: string[], i: number, commentMask: boolean[]): boolean {
  const isCommentLine = (idx: number) =>
    idx >= 0 && idx < lines.length && commentMask[idx] && !SUPPRESS_TAG.test(lines[idx]);
  return isCommentLine(i - 1) || isCommentLine(i + 1);
}

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const p = join(dir, entry);
    const st = statSync(p);
    if (st.isDirectory()) yield* walk(p);
    else if (entry.endsWith(".ts") || entry.endsWith(".svelte")) yield p;
  }
}

// truncated-sibling — a model write whose file_path was cut mid-stream
// leaves a sibling file whose name is a proper prefix of the intended
// file's name, carrying the full content (e.g. `AG` next to `AGENTS.md`,
// `foo.t` next to `foo.ts`). Flag the prefix file only when its content is
// byte-identical to the longer sibling — name-prefix alone has legitimate
// cases (Dockerfile vs Dockerfile.prod never share content).
function* walkAll(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) yield* walkAll(p);
    else yield p;
  }
}

function checkTruncatedSiblings(srcDir: string): Violation[] {
  const out: Violation[] = [];
  const byDir = new Map<string, string[]>();
  for (const f of walkAll(srcDir)) {
    const d = dirname(f);
    (byDir.get(d) ?? byDir.set(d, []).get(d)!).push(f);
  }
  for (const files of byDir.values()) {
    for (const f of files) {
      const name = basename(f);
      for (const g of files) {
        if (g === f || !basename(g).startsWith(name) || basename(g) === name) continue;
        if (statSync(f).size !== statSync(g).size) continue;
        if (!readFileSync(f).equals(readFileSync(g))) continue;
        out.push({
          file: relative(srcDir, f).replace(/\\/g, "/"), line: 1, rule: "truncated-sibling",
          text: name, hint: `truncated-write sibling of ${basename(g)} — delete this file`,
        });
      }
    }
  }
  return out;
}

function isTestFile(p: string): boolean {
  return (
    p.includes("__tests__") ||
    /\.(test|spec)\.ts$/.test(p) ||
    /[\\/]tests?[\\/]/.test(p)
  );
}

function checkFile(file: string, srcDir: string, rules: Set<RuleId>, i18nNamespaces?: ReadonlySet<string>, cfgRuleScopes?: ReadonlyMap<RuleId, { allowPaths?: RegExp; appliesTo?: RegExp }>): Violation[] {
  const out: Violation[] = [];
  const lines = readFileSync(file, "utf8").split("\n");
  const rel = relative(srcDir, file).replace(/\\/g, "/");
  const commentMask = commentLineMask(lines);

  // Per-file rule scope: allowPaths skips the file entirely for that rule;
  // appliesTo restricts where the rule fires at all.
  const activeLineRules = LINE_RULES.filter(
    (r) =>
      rules.has(r.id) &&
      !r.allowPaths?.test(rel) &&
      (!r.appliesTo || r.appliesTo.test(rel)),
  );

  // File-level exemption — scanned before the loop; still requires a reason.
  const fileExempt = lines.map((l) => parseExempt(l, true)).find(Boolean) ?? null;
  const fileExemptLine = lines.findIndex((l) => l.includes("standards-exempt-file:")) + 1;
  if (fileExempt && !fileExempt.hasReason) {
    out.push({
      file: rel, line: fileExemptLine, rule: "exempt-no-reason",
      text: lines[fileExemptLine - 1]?.trim() ?? "", hint: "standards-exempt-file requires a reason after '—'",
    });
  }
  const isExempted = (exempt: { rules: Set<string>; hasReason: boolean } | null, id: string) =>
    (exempt?.hasReason && (exempt.rules.has(id) || exempt.rules.has("all"))) ||
    (fileExempt?.hasReason && (fileExempt.rules.has(id) || fileExempt.rules.has("all")));

  /** Exempt-comment lines already flagged for trying to suppress a
   *  governance rule — one `exempt-governance` finding per tag per rule. */
  const governanceFlagged = new Set<string>();

  // `@Calculated(...)` argument context — the decorator OWNS raw SQL by
  // contract: entity classes are the one sanctioned place for projection
  // expressions (they never reach DDL; the DAL projects them on read).
  // A SQL-shaped string inside the call's argument list is legal; the
  // raw-sql ban still applies everywhere else. Track paren depth from the
  // `@Calculated(` token until the call closes.
  let calculatedDepth = 0;
  const parenDelta = (s: string): number => {
    let d = 0;
    for (const ch of s) {
      if (ch === "(") d++;
      else if (ch === ")") d--;
    }
    return d;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isCommentOnly(line)) continue;

    const exemptHere = parseExempt(line);
    const exemptAbove = i > 0 ? parseExempt(lines[i - 1]) : null;
    const exempt = exemptHere ?? exemptAbove;

    if (exempt && !exempt.hasReason) {
      out.push({
        file: rel, line: i + 1, rule: "exempt-no-reason",
        text: line.trim(), hint: "standards-exempt requires a reason after '—'",
      });
    }

    // Inside a `@Calculated(` argument list? The decorator line itself
    // opens the context; the depth returns to 0 when the call closes.
    const atCalculated = line.indexOf("@Calculated(");
    const inCalculated =
      calculatedDepth > 0 ? calculatedDepth + parenDelta(line) > 0 : atCalculated !== -1;
    if (atCalculated !== -1) {
      calculatedDepth = parenDelta(line.slice(atCalculated + "@Calculated".length));
    } else if (calculatedDepth > 0) {
      calculatedDepth += parenDelta(line);
    }

    /** Flag an exemption tag that tried to suppress a governance rule —
     *  the attempt is itself a finding (one per tag per rule). */
    const flagGovernanceExempt = (ruleId: RuleId) => {
      const tagLine = exemptHere ? i + 1 : exemptAbove ? i : fileExemptLine;
      const flagKey = `${tagLine}:${ruleId}`;
      if (governanceFlagged.has(flagKey)) return;
      governanceFlagged.add(flagKey);
      out.push({
        file: rel, line: tagLine, rule: "exempt-governance",
        text: lines[tagLine - 1]?.trim() ?? "",
        hint: `standards-exempt cannot suppress '${ruleId}' — exemptions for governance rules live only in .devin/check-standards.json allowPaths`,
      });
    };

    for (const rule of activeLineRules) {
      if (!rule.pattern.test(line)) continue;
      if (rule.unless?.test(line)) continue;
      if (isExempted(exempt, rule.id)) {
        if (!NO_EXEMPT_RULES.has(rule.id)) continue;
        flagGovernanceExempt(rule.id);
      }
      out.push({ file: rel, line: i + 1, rule: rule.id, text: line.trim(), hint: rule.hint });
      break; // one finding per line keeps output readable
    }

    const rawSqlScope = cfgRuleScopes?.get("raw-sql");
    if (
      rules.has("raw-sql") && !inCalculated &&
      !rawSqlScope?.allowPaths?.test(rel) &&
      (!rawSqlScope?.appliesTo || rawSqlScope.appliesTo.test(rel))
    ) {
      STRING_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = STRING_RE.exec(line))) {
        if (SQL_SHAPES.test(m[0])) {
          if (isExempted(exempt, "raw-sql") && NO_EXEMPT_RULES.has("raw-sql")) {
            flagGovernanceExempt("raw-sql");
          }
          if (!isExempted(exempt, "raw-sql") || NO_EXEMPT_RULES.has("raw-sql")) {
            out.push({ file: rel, line: i + 1, rule: "raw-sql", text: line.trim(), hint: "raw SQL literal — use entity DSL/Repository" });
          }
          break;
        }
      }
    }

    if (i18nNamespaces) {
      const allowed = [...i18nNamespaces].join(", ");
      /** ns-check + (when ns passes) grammar-check one proven literal. */
      const checkKey = (lit: string, what: string) => {
        const ns = lit.split(".")[0]!;
        if (!i18nNamespaces.has(ns)) {
          out.push({
            file: rel,
            line: i + 1,
            rule: "i18n-key-ns" as RuleId,
            text: line.trim(),
            hint: `${what} namespace '${ns}' is outside this repo's allowlist {${allowed}} — a module's literals may cite only its declared namespaces`,
          });
        } else if (!KEY_GRAMMAR.test(lit)) {
          out.push({
            file: rel,
            line: i + 1,
            rule: "i18n-key-grammar" as RuleId,
            text: line.trim(),
            hint: `${what} '${lit}' violates the segment grammar — every segment must be [a-z0-9_]+ (lowercase snake_case), ≥2 dot-separated segments`,
          });
        }
      };
      /** Template body — provable only through its static prefix: a `.`
       *  before the first `${` completes the namespace segment; the
       *  grammar check runs on completed segments (or the whole body
       *  when no interpolation exists). */
      const checkTemplate = (body: string, what: string) => {
        const prefix = body.split("${")[0]!;
        if (!prefix.includes(".")) return; // ns segment incomplete — unprovable
        if (prefix === body) return checkKey(prefix, `${what} template`);
        const ns = prefix.split(".")[0]!;
        if (!i18nNamespaces.has(ns)) {
          out.push({
            file: rel,
            line: i + 1,
            rule: "i18n-key-ns" as RuleId,
            text: line.trim(),
            hint: `${what} template namespace '${ns}' is outside this repo's allowlist {${allowed}} — a module's literals may cite only its declared namespaces`,
          });
          return;
        }
        const completed = prefix.replace(/[^.]*$/, "").replace(/\.$/, "");
        if (completed.includes(".") && !KEY_GRAMMAR.test(completed)) {
          out.push({
            file: rel,
            line: i + 1,
            rule: "i18n-key-grammar" as RuleId,
            text: line.trim(),
            hint: `${what} template prefix '${completed}' violates the segment grammar — every segment must be [a-z0-9_]+ (lowercase snake_case), ≥2 dot-separated segments`,
          });
        }
      };
      let m: RegExpExecArray | null;
      I18N_KEY_LITERAL.lastIndex = 0;
      while ((m = I18N_KEY_LITERAL.exec(line))) {
        if (NON_I18N_KEY_FIELDS.has(m[1]!)) continue;
        const lit = m[2]!;
        if (!lit.includes(".")) continue; // field-name, not an i18n key
        checkKey(lit, "i18n key");
      }
      T_CALL_LITERAL.lastIndex = 0;
      while ((m = T_CALL_LITERAL.exec(line))) {
        const lit = m[1]!;
        if (!lit.includes(".")) continue;
        checkKey(lit, "t() literal");
      }
      I18N_KEY_TEMPLATE.lastIndex = 0;
      while ((m = I18N_KEY_TEMPLATE.exec(line))) {
        if (NON_I18N_KEY_FIELDS.has(m[1]!)) continue;
        checkTemplate(m[2]!, "i18n key");
      }
      T_CALL_TEMPLATE.lastIndex = 0;
      while ((m = T_CALL_TEMPLATE.exec(line))) {
        checkTemplate(m[1]!, "t()");
      }
    }
  }

  if (rules.has("entity-nullable-explicit")) {
    const exemptAt = (i: number) =>
      parseExempt(lines[i]) ?? (i > 0 ? parseExempt(lines[i - 1]) : null);
    out.push(...checkEntityNullableExplicit(lines, rel, isExempted, exemptAt));
  }

  if (rules.has("entity-type-declared")) {
    const exemptAt = (i: number) =>
      parseExempt(lines[i]) ?? (i > 0 ? parseExempt(lines[i - 1]) : null);
    out.push(...checkEntityTypeDeclared(lines, rel, isExempted, exemptAt));
  }

  if (rules.has("schema-honest-format")) {
    const exemptAt = (i: number) =>
      parseExempt(lines[i]) ?? (i > 0 ? parseExempt(lines[i - 1]) : null);
    out.push(...checkSchemaHonesty(lines, rel, isExempted, exemptAt));
  }

  // raw-switch structural pass — multi-line import lists. Scope mirrors
  // the activeLineRules filter (config-injected allowPaths/appliesTo).
  const rawSwitchRule = LINE_RULES.find((r) => r.id === "raw-switch");
  if (
    rules.has("raw-switch") &&
    rawSwitchRule &&
    !rawSwitchRule.allowPaths?.test(rel) &&
    (!rawSwitchRule.appliesTo || rawSwitchRule.appliesTo.test(rel))
  ) {
    const exemptAt = (i: number) =>
      parseExempt(lines[i]) ?? (i > 0 ? parseExempt(lines[i - 1]) : null);
    out.push(...checkRawSwitch(lines, rel, isExempted, exemptAt));
  }

  // panel-layout — every file under the appliesTo scope mounts
  // SheetPanelLayout as its root anatomy. Scope mirrors activeLineRules.
  const panelLayoutRule = LINE_RULES.find((r) => r.id === "panel-layout");
  if (
    rules.has("panel-layout") &&
    panelLayoutRule &&
    !panelLayoutRule.allowPaths?.test(rel) &&
    (!panelLayoutRule.appliesTo || panelLayoutRule.appliesTo.test(rel)) &&
    !lines.some((l) => l.includes("<SheetPanelLayout"))
  ) {
    const exempt = parseExempt(lines[0]);
    if (!isExempted(exempt, "panel-layout")) {
      out.push({
        file: rel,
        line: 1,
        rule: "panel-layout",
        text: basename(rel),
        hint: "every sheet panel mounts <SheetPanelLayout> as its root anatomy (header/toolbar/content/footer)",
      });
    }
  }

  // panel-button-testid — attribute-block pass: a `<button` opening tag
  // spans multiple lines and its handlers carry `=>`, so the tag is only
  // known to be closed when a line TRIMMED ends with `>` (or `/>`). Scan
  // at most 15 lines; `data-testid` seen anywhere before close clears it.
  const panelTestidRule = LINE_RULES.find((r) => r.id === "panel-button-testid");
  if (
    rules.has("panel-button-testid") &&
    panelTestidRule &&
    !panelTestidRule.allowPaths?.test(rel) &&
    (!panelTestidRule.appliesTo || panelTestidRule.appliesTo.test(rel))
  ) {
    const exemptAt = (i: number) =>
      parseExempt(lines[i]) ?? (i > 0 ? parseExempt(lines[i - 1]) : null);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (commentMask[i] || !line.includes("<button")) continue;
      let hasTestid = false;
      for (let j = i; j < lines.length && j - i < 15; j++) {
        const l = lines[j];
        if (l.includes("data-testid")) {
          hasTestid = true;
          break;
        }
        const tr = l.trimEnd();
        if (tr.endsWith(">") || tr.endsWith("/>")) break;
      }
      if (hasTestid) continue;
      const exempt = exemptAt(i);
      if (isExempted(exempt, "panel-button-testid")) continue;
      out.push({
        file: rel,
        line: i + 1,
        rule: "panel-button-testid",
        text: line.trim(),
        hint: "interactive controls carry data-testid (<scope>-<purpose>, kebab-case) — E2E locators are brittle-on-purpose by convention",
      });
    }
  }

  // panel-chrome-class — attribute-block pass: on a stock component the
  // literal class= carries LAYOUT utilities only (min-w-0/w-full/grow/
  // shrink/self/margins/position). Geometry + typography utilities
  // (h-N, text-<size>, font-*, p*-N, rounded, ring, shadow, opacity)
  // reshape the component-owned chrome — the bespoke-look drift. Dynamic
  // class={expr} is opaque to the audit (shared chrome constants live
  // there); only literal class strings are checked.
  const panelChromeRule = LINE_RULES.find((r) => r.id === "panel-chrome-class");
  if (
    rules.has("panel-chrome-class") &&
    panelChromeRule &&
    !panelChromeRule.allowPaths?.test(rel) &&
    (!panelChromeRule.appliesTo || panelChromeRule.appliesTo.test(rel))
  ) {
    const STOCK_COMP =
      /<(Input|TextInput|Textarea|ComboSelect|SearchInput|NumericInput|CopyButton|Button|ButtonGroup|Badge|Switch|SwitchField|Checkbox|CheckboxField|Label|Select)\b/;
    // Token boundary = start-or-whitespace (tailwind classes are
    // space-separated): `\b` would match `w-0` inside `min-w-0` and `p-1`
    // inside `gap-1` — both sanctioned layout utilities.
    const CHROME_UTIL =
      /(?:^|\s)(?:h-(?:\d|\[)|min-h-|max-h-|w-(?:\d|\[)|text-(?:xs|sm|base|lg|xl|\d+xl|\[)|font-(?:thin|extralight|light|normal|medium|semibold|bold|extrabold|black|sans|serif|mono)|leading-|tracking-|p[xytblrse]?-(?:\d|\[)|rounded|ring-|shadow-|opacity-)/;
    const CLASS_ATTR = /\bclass\s*=\s*["']([^"']*)["']/;
    // Canonical version-history badge anatomy (FormPageLayout /
    // ConfigListRow / sheet footers) — contract chrome, not drift: every
    // class token must belong to this set for the carve to apply.
    const VERSION_BADGE_ANATOMY = new Set([
      "text-xs",
      "font-semibold",
      "border",
      "border-primary",
      "cursor-pointer",
      "hover:bg-primary/10",
    ]);
    const exemptAt = (i: number) =>
      parseExempt(lines[i]) ?? (i > 0 ? parseExempt(lines[i - 1]) : null);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (commentMask[i] || !STOCK_COMP.test(line)) continue;
      let block = line;
      for (let j = i + 1; j < lines.length && j - i < 15; j++) {
        if (lines[j - 1].trimEnd().endsWith(">") || lines[j - 1].trimEnd().endsWith("/>")) break;
        block += "\n" + lines[j];
      }
      const m = block.match(CLASS_ATTR);
      if (!m || !CHROME_UTIL.test(m[1])) continue;
      if (
        /<Badge\b/.test(block) &&
        m[1]
          .split(/\s+/)
          .every((t) => VERSION_BADGE_ANATOMY.has(t))
      )
        continue;
      const exempt = exemptAt(i);
      if (isExempted(exempt, "panel-chrome-class")) continue;
      out.push({
        file: rel,
        line: i + 1,
        rule: "panel-chrome-class",
        text: line.trim(),
        hint: "stock component chrome is the contract — class= carries LAYOUT only (min-w-0/w-full/grow/shrink/self/margins/position); height, font size/weight, padding, radius and shadows are component-owned",
      });
    }
  }

  // panel-footer-chrome — a panel declaring FOOT content (`{#snippet footer}`
  // or `footer={…}` prop) must render it through <SheetPanelFooter>: the
  // layout owns the muted strip, the footer component owns right-aligned
  // natural-width CTAs. Input-box feet (chat) are exempt via allowPaths.
  const panelFooterRule = LINE_RULES.find((r) => r.id === "panel-footer-chrome");
  if (
    rules.has("panel-footer-chrome") &&
    panelFooterRule &&
    !panelFooterRule.allowPaths?.test(rel) &&
    (!panelFooterRule.appliesTo || panelFooterRule.appliesTo.test(rel))
  ) {
    const declaresFoot = lines.some(
      (l) => /\{#snippet\s+\w*[Ff]ooter\b/.test(l) || /\bfooter\s*=\s*\{/.test(l),
    );
    if (declaresFoot && !lines.some((l) => l.includes("<SheetPanelFooter"))) {
      const footLine = lines.findIndex(
        (l) => /\{#snippet\s+\w*[Ff]ooter\b/.test(l) || /\bfooter\s*=\s*\{/.test(l),
      );
      const exempt =
        parseExempt(lines[footLine]) ?? (footLine > 0 ? parseExempt(lines[footLine - 1]) : null);
      if (!isExempted(exempt, "panel-footer-chrome")) {
        out.push({
          file: rel,
          line: footLine + 1,
          rule: "panel-footer-chrome",
          text: lines[footLine]?.trim() ?? "",
          hint: "panel FOOT content goes through <SheetPanelFooter> — right-aligned natural-width CTAs on the layout-owned muted strip (w-full/p-3 wrapper footers are the old pattern)",
        });
      }
    }
  }

  // panel-footer-start / panel-footer-cta — SheetPanelFooter is a split
  // contract: {#snippet start} = the LEFT legend/meta slot (status badges,
  // KeyboardHints, meta text — NO interactive controls); the default group
  // = the RIGHT-aligned CTA slot (buttons/links ONLY — a bare Badge or
  // status text there is legend/meta misplaced out of the start slot).
  const panelStartRule = LINE_RULES.find((r) => r.id === "panel-footer-start");
  const panelCtaRule = LINE_RULES.find((r) => r.id === "panel-footer-cta");
  const footerRuleActive = (rule: Rule | undefined, id: RuleId) =>
    !!rule &&
    rules.has(id) &&
    !rule.allowPaths?.test(rel) &&
    (!rule.appliesTo || rule.appliesTo.test(rel));
  const startActive = footerRuleActive(panelStartRule, "panel-footer-start");
  const ctaActive = footerRuleActive(panelCtaRule, "panel-footer-cta");
  if (
    (startActive || ctaActive) &&
    lines.some((l) => l.includes("<SheetPanelFooter"))
  ) {
    // Ranges: <SheetPanelFooter …> … </SheetPanelFooter>; inside each,
    // {#snippet start} … {/snippet} bounds the legend slot.
    const footerRanges: [number, number][] = [];
    let footOpen = -1;
    for (let i = 0; i < lines.length; i++) {
      if (/<SheetPanelFooter\b/.test(lines[i])) footOpen = i;
      if (footOpen >= 0 && /<\/SheetPanelFooter>/.test(lines[i])) {
        footerRanges.push([footOpen, i]);
        footOpen = -1;
      }
    }
    for (const [fa, fb] of footerRanges) {
      let sa = -1; // {#snippet start} line
      let sb = -1; // its {/snippet} line
      for (let i = fa + 1; i < fb; i++) {
        if (/\{#snippet\s+start\b/.test(lines[i])) sa = i;
        else if (/\{\/snippet\}/.test(lines[i]) && sa >= 0 && sb < 0) sb = i;
        else if (
          startActive &&
          sa >= 0 &&
          sb < 0 &&
          !commentMask[i] &&
          /<Button\b|<button\b|<a\b/.test(lines[i])
        ) {
          // A <button>/<a> whose content is a <Badge> is a badge-affordance
          // — the version-history drill: visually a legend badge, not a
          // commit CTA. The wrapper exists to attach the click handler.
          let badgeAffordance = false;
          if (!/<Button\b/.test(lines[i])) {
            for (let j = i; j < Math.min(i + 10, fb); j++) {
              if (/<Badge\b/.test(lines[j])) {
                badgeAffordance = true;
                break;
              }
              if (/<\/button>|<\/a>/.test(lines[j])) break;
              if (j > i && /<button\b|<a\b|<Button\b/.test(lines[j])) break;
            }
          }
          if (!badgeAffordance) {
            const exempt = parseExempt(lines[i]) ?? parseExempt(lines[i - 1]);
            if (!isExempted(exempt, "panel-footer-start")) {
              out.push({
                file: rel,
                line: i + 1,
                rule: "panel-footer-start",
                text: lines[i].trim(),
                hint: "commit CTAs live in the right-aligned SheetPanelFooter default group — {#snippet start} is for legend/meta content (status badges, meta text; a button-wrapped Badge stays: it IS a badge)",
              });
            }
          }
        }
      }
      // A Badge nested inside an open <button>/<Button>/<a> is the CTA's
      // chrome (the version-history drill badge) — only a standalone one
      // is misplaced meta content.
      if (ctaActive) {
        let interactive = 0;
        for (let i = fa + 1; i < fb; i++) {
          if (sa >= 0 && i >= sa && i <= sb) continue;
          if (commentMask[i]) continue;
          const opens = (lines[i].match(/<(?:button|Button|a)\b/g) ?? []).length;
          const closes = (lines[i].match(/<\/(?:button|Button|a)>/g) ?? []).length;
          if (interactive === 0 && opens === 0 && /<Badge\b/.test(lines[i])) {
            const exempt = parseExempt(lines[i]) ?? parseExempt(lines[i - 1]);
            if (!isExempted(exempt, "panel-footer-cta")) {
              out.push({
                file: rel,
                line: i + 1,
                rule: "panel-footer-cta",
                text: lines[i].trim(),
                hint: "bare Badge in the CTA group — legend/meta content lives in {#snippet start}; wrap in a button/link only when it IS the drill affordance",
              });
            }
          }
          interactive += opens - closes;
          if (interactive < 0) interactive = 0;
        }
      }
    }
  }

  // panel-toolbar-tools — when a panel declares {#snippet toolbar}, tool
  // elements (segmented ButtonGroup, SearchInput) must live INSIDE that
  // snippet range: a tool rendered in CONTENT lands under the toolbar's
  // border-b and reads as a second header band.
  const panelToolsRule = LINE_RULES.find((r) => r.id === "panel-toolbar-tools");
  if (
    rules.has("panel-toolbar-tools") &&
    panelToolsRule &&
    !panelToolsRule.allowPaths?.test(rel) &&
    (!panelToolsRule.appliesTo || panelToolsRule.appliesTo.test(rel)) &&
    lines.some((l) => /\{#snippet\s+toolbar\b/.test(l))
  ) {
    const toolbarRanges: [number, number][] = [];
    const stack: { name: string; line: number }[] = [];
    for (let i = 0; i < lines.length; i++) {
      const open = lines[i].match(/\{#snippet\s+(\w+)/);
      if (open) stack.push({ name: open[1], line: i });
      if (/\{\/snippet\}/.test(lines[i])) {
        const top = stack.pop();
        if (top?.name === "toolbar") toolbarRanges.push([top.line, i]);
      }
    }
    const inToolbar = (i: number) =>
      toolbarRanges.some(([a, b]) => i > a && i < b);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (commentMask[i]) continue;
      if (!/<ButtonGroup|<SearchInput\b/.test(line)) continue;
      if (inToolbar(i)) continue;
      const exempt = parseExempt(line) ?? (i > 0 ? parseExempt(lines[i - 1]) : null);
      if (isExempted(exempt, "panel-toolbar-tools")) continue;
      out.push({
        file: rel,
        line: i + 1,
        rule: "panel-toolbar-tools",
        text: line.trim(),
        hint: "tools live inside {#snippet toolbar} (mode/connector ButtonGroup, SearchInput) — a tool in CONTENT lands under the toolbar border-b and reads as a second header",
      });
    }
  }

  // nav-decl-access — a file declaring a ModuleNavDeclaration must set
  // module-level `access:` somewhere (top-level decl property). Item-level
  // access alone also satisfies the literal check by design — exact-value
  // enforcement lives in `validateNavDeclaration` at enrollment; this lint
  // only proves the omission does not pass silently.
  if (
    rules.has("nav-decl-access") &&
    basename(file) === "nav-declaration.ts" &&
    lines.some((l) => l.includes("ModuleNavDeclaration"))
  ) {
    const declLine = lines.findIndex((l) => l.includes("ModuleNavDeclaration"));
    const hasAccess = lines.some((l) => /^\s*access\s*:/.test(l));
    if (!hasAccess) {
      const exempt =
        parseExempt(lines[declLine]) ?? (declLine > 0 ? parseExempt(lines[declLine - 1]) : null);
      if (!isExempted(exempt, "nav-decl-access")) {
        out.push({
          file: rel,
          line: declLine + 1,
          rule: "nav-decl-access",
          text: lines[declLine]?.trim() ?? "",
          hint: "nav declaration must set module-level `access:` (accessNamespace(code, part_of)) — declared nav is exposed surface; ungated modules are not allowed",
        });
      }
    }
  }

  // suppress-no-reason — reason forms: ` -- <reason>` on the same line, or
  // a non-suppression comment line directly adjacent. Prose mentions of a
  // tag inside doc blocks pass via the adjacent clause (they read as
  // explained — quality of the reason is for review, presence is what the
  // rule enforces).
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!SUPPRESS_TAG.test(line)) continue;
    if (SUPPRESS_TAIL.test(line)) continue;
    if (!suppressExplained(lines, i, commentMask)) {
      out.push({
        file: rel,
        line: i + 1,
        rule: "suppress-no-reason",
        text: line.trim(),
        hint: "linter/compiler suppression needs an explicit reason — ` -- <reason>' inline or an adjacent explanatory comment",
      });
    }
  }
  return out;
}

// i18n-key-ns — captures `*_key:`/`*Key:` string literals (`label_key`,
// `title_key`, `labelKey`, `messageKey`, `errorScopeKey`, …) whose value is
// namespaced (`"ns.rest"`). The first
// segment must be in the repo's configured `i18n_namespaces` allowlist.
// Single-segment values (`sort_key: "key"` — a field name, not i18n) are
// skipped by requiring a dot in the literal.
// i18n-key-grammar — same literal, full capture: every dot-separated
// segment must be `[a-z0-9_]+` (the ONE grammar, mirrors @primebrick/core
// TRANSLATION_KEY_GRAMMAR — this tool is zero-dep by design). Also covers
// `t(`/`$t(`/`tFn(` callsite literals via T_CALL_LITERAL below.
const KEY_GRAMMAR = /^[a-z0-9_]+(\.[a-z0-9_]+)+$/;
// Not every `*_key`/`*Key` carries an i18n key — the field name is captured
// so NON_I18N_KEY_FIELDS can be skipped. `system_key`/`systemKey` is the
// callable-subject field (`system_key: "ai.partition_maintenance"` is a
// NATS subject, not a translation) — checking it against the i18n
// allowlist is a false positive by construction. The credential family
// (apiKey & co.) can legitimately hold dotted non-i18n values
// (`apiKey: "v1.x"`) — denylisted preemptively: a real i18n field never
// carries one of these names.
const NON_I18N_KEY_FIELDS = new Set([
  "system_key",
  "systemKey",
  "apiKey",
  "privateKey",
  "publicKey",
  "sshKey",
]);
const I18N_KEY_LITERAL = /\b(\w*_key|\w*Key|tooltip|tooltip_title)\s*:\s*["'`]([a-zA-Z][a-zA-Z0-9_.]*)["'`]/g;
const T_CALL_LITERAL = /\b(?:\$?t|tFn)\(\s*["'`]([a-zA-Z][a-zA-Z0-9_.]*)["'`]/g;
// Template literals — `t(`ns.rest.${x}`)` / `field_key: `ns.rest.${x}`` —
// evade the quoted-literal patterns (the `${` breaks the tail). The
// checkable surface is the STATIC prefix before the first `${`: when it
// already contains a `.`, the namespace segment is complete and provable.
// A template that opens with `${` — or breaks inside the first segment —
// is unprovable and skipped: a static analyzer flags what it can prove.
const I18N_KEY_TEMPLATE = /\b(\w*_key|\w*Key|tooltip|tooltip_title)\s*:\s*`([^`]*)`/g;
const T_CALL_TEMPLATE = /\b(?:\$?t|tFn)\(\s*`([^`]*)`/g;

// i18n-sql-ns — db-meta seed boundary: a patch may insert translation keys
// only inside the namespace owned by the target schema. Canonical rule
// (mirrors @primebrick/core `translationKeyNamespace` — this tool is
// zero-dep by design): `public` → `app`, else the schema name itself.
const SQL_INSERT_TRANSLATIONS = /INSERT\s+INTO\s+"?(\w+)"?\.translations/i;
// First tuple literal when key-shaped (`ns.rest` — no `'` inside, so `[^']*`
// is safe): captures the WHOLE key so grammar applies, not just the prefix.
const SQL_TUPLE_KEY = /\(\s*'([a-z][a-z0-9_]*\.[^']*)'/g;

function sqlKeyNamespace(schema: string): string {
  return schema === "public" ? "app" : schema;
}

/** Scan db-meta/patches/*.sql for translation seeds violating the schema→namespace boundary. */
function checkTranslationSeedPatches(repoRoot: string, exemptFiles: ReadonlySet<string>): Violation[] {
  const out: Violation[] = [];
  const dir = join(repoRoot, "db-meta", "patches");
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".sql") && !exemptFiles.has(f));
  } catch {
    return out; // no db-meta/patches in this repo — rule does not apply
  }
  for (const f of files) {
    const lines = readFileSync(join(dir, f), "utf8").split("\n");
    let targetSchema: string | null = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const ins = line.match(SQL_INSERT_TRANSLATIONS);
      if (ins) targetSchema = ins[1].toLowerCase();
      if (targetSchema) {
        SQL_TUPLE_KEY.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = SQL_TUPLE_KEY.exec(line))) {
          const expected = sqlKeyNamespace(targetSchema);
          const lit = m[1]!;
          if (!lit.startsWith(`${expected}.`)) {
            out.push({
              file: `db-meta/patches/${f}`,
              line: i + 1,
              rule: "i18n-sql-ns" as RuleId,
              text: line.trim(),
              hint: `keys seeded into ${targetSchema}.translations must start with '${expected}.' — a schema owns only its own namespace`,
            });
          } else if (!KEY_GRAMMAR.test(lit)) {
            out.push({
              file: `db-meta/patches/${f}`,
              line: i + 1,
              rule: "i18n-key-grammar" as RuleId,
              text: line.trim(),
              hint: `seeded key '${lit}' violates the segment grammar — every segment must be [a-z0-9_]+ (lowercase snake_case), ≥2 dot-separated segments`,
            });
          }
        }
        if (/;\s*(?:--.*)?$/.test(line) && !/INSERT\s+INTO/i.test(line)) targetSchema = null;
      }
    }
  }
  return out;
}

// i18n-language-literal — db-meta seed boundary: every `language` literal
// inside a statement touching `*.translations` must be in
// SUPPORTED_LANGUAGES (@primebrick/core — imported above via the same
// sibling-checkout relative-path contract as HONEST_FORMAT_HINTS).
// Positional by contract: the literal is read at the `language` column
// index of the INSERT column list (translation VALUES may legitimately be
// any short word — 'or', 'day', 'zu' — so shape-matching is unsound) or
// out of explicit `language = 'x'` / `language IN (...)` clauses.
const SQL_INS_TRANSLATIONS_COLS = /INSERT\s+INTO\s+"?(\w+)"?\s*\.\s*"?translations"?\s*\(([^)]*)\)/i;
const SQL_STATEMENT_TRANSLATIONS = /\b(?:UPDATE|ALTER\s+TABLE)\s+"?(\w+)"?\s*\.\s*"?translations"?\b/i;
const SQL_LANGUAGE_EQ = /\blanguage\s*=\s*'([^']*)'/i;
const SQL_LANGUAGE_IN = /\blanguage\s+IN\s*\(([^)]*)\)/i;

/** Split a SQL tuple body on top-level commas (quote + paren aware, '' escape). */
function splitSqlTuple(body: string): string[] {
  const out: string[] = [];
  let depth = 0, cur = "", inQuote = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (inQuote) {
      cur += ch;
      if (ch === "'") {
        if (body[i + 1] === "'") cur += body[++i];
        else inQuote = false;
      }
      continue;
    }
    if (ch === "'") { inQuote = true; cur += ch; continue; }
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Scan db-meta/patches/*.sql for `language` literals outside the supported vocabulary. */
function checkTranslationLanguageLiterals(repoRoot: string, exemptFiles: ReadonlySet<string>): Violation[] {
  const out: Violation[] = [];
  const dir = join(repoRoot, "db-meta", "patches");
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".sql") && !exemptFiles.has(f));
  } catch {
    return out; // no db-meta/patches in this repo — rule does not apply
  }
  const supported = new Set<string>(SUPPORTED_LANGUAGES);
  const push = (f: string, line: number, text: string, lit: string) =>
    out.push({
      file: `db-meta/patches/${f}`,
      line,
      rule: "i18n-language-literal" as RuleId,
      text,
      hint: `language literal '${lit}' is not in SUPPORTED_LANGUAGES (@primebrick/core: ${SUPPORTED_LANGUAGES.join(", ")}) — full BCP-47 tags only`,
    });
  for (const f of files) {
    const lines = readFileSync(join(dir, f), "utf8").split("\n");
    let langIdx = -1;
    let stmtCtx = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const ins = line.match(SQL_INS_TRANSLATIONS_COLS);
      if (ins) {
        langIdx = ins[2]!.split(",").map((c) => c.trim().replace(/"/g, "").toLowerCase()).indexOf("language");
        stmtCtx = true;
        // SELECT-from-VALUES shape (`INSERT … (cols) SELECT <list> FROM (VALUES …) seed`):
        // the row tuples carry only the seed data columns, ordered as the
        // alias.col references appear in the selectlist — the language literal
        // sits at the ordinal of `language` among those references, not at the
        // INSERT column-list index. Full-arity INSERT … VALUES keeps the
        // column-list index (the canonical shape; this shape is equally
        // legitimate when per-row generation expressions like uuidv7() ride
        // the selectlist).
        const lookahead = lines.slice(i + 1, i + 8).join("\n");
        const selMatch = lookahead.match(/SELECT\s+(.*?)\bFROM\s*\(\s*VALUES/is);
        if (selMatch) {
          const refs = [...selMatch[1]!.matchAll(/\b[a-z_]\w*\.(\w+)/gi)].map((m) => m[1]!.toLowerCase());
          const ord = refs.indexOf("language");
          if (ord >= 0) langIdx = ord;
        }
      }
      if (SQL_STATEMENT_TRANSLATIONS.test(line)) stmtCtx = true;
      if (stmtCtx) {
        const eq = line.match(SQL_LANGUAGE_EQ);
        if (eq && !supported.has(eq[1]!)) push(f, i + 1, line.trim(), eq[1]!);
        const inn = line.match(SQL_LANGUAGE_IN);
        if (inn) {
          for (const lit of inn[1]!.split(",")) {
            const v = lit.trim().replace(/'/g, "");
            if (v && !supported.has(v)) push(f, i + 1, line.trim(), v);
          }
        }
        if (langIdx >= 0 && line.includes("'")) {
          // Every top-level `(...)` group after `VALUES` is a candidate
          // row tuple — the shape `^\s*\(` alone misses `VALUES (` on the
          // same line and multi-row `(...), (...)` statements.
          const valuesPos = line.toUpperCase().indexOf("VALUES");
          const scanFrom = valuesPos >= 0 ? valuesPos : 0;
          let depth = 0, inQuote = false, tupleStart = -1;
          for (let p = scanFrom; p < line.length; p++) {
            const ch = line[p]!;
            if (inQuote) {
              if (ch === "'") { if (line[p + 1] === "'") p++; else inQuote = false; }
              continue;
            }
            if (ch === "'") { inQuote = true; continue; }
            if (ch === "(") { if (depth === 0) tupleStart = p; depth++; }
            else if (ch === ")") {
              depth--;
              if (depth === 0 && tupleStart >= 0) {
                const cell = splitSqlTuple(line.slice(tupleStart + 1, p))[langIdx];
                const lm = cell?.match(/^'(.*)'$/s);
                if (lm && !supported.has(lm[1]!)) push(f, i + 1, line.trim(), lm[1]!);
                tupleStart = -1;
              }
            }
          }
        }
      }
      if (stmtCtx && /;\s*(?:--.*)?$/.test(line)) { langIdx = -1; stmtCtx = false; }
    }
  }
  return out;
}

// i18n-sql-key-ref — db-meta seed boundary for REFERENCES: `*_key`/
// tooltip-family values inside INSERT/UPDATE statements may cite only the
// repo's declared `i18n_namespaces` (the module contract) — or, when the
// repo declares none, {app, <statement target's namespace>}: a US patch
// writing `job.config_entries` may reference `app.*`/`job.*` and nothing
// else. Three surfaces per statement:
//   • column refs — `*_key`/`tooltip` cells at their position in the
//     INSERT column list (`label_key`, `description_key`, …)
//   • SET refs — `UPDATE … SET x_key = 'ns.x'`, incl. ON CONFLICT clauses
//   • nested JSON refs — `"label_key": "ns.x"` inside type_config/meta
//     string literals
// `*.translations` targets are skipped: the seeded `key` column is data,
// and the write boundary is i18n-sql-ns's job — this rule guards the
// reference side. NON_I18N_KEY_FIELDS are skipped (callable subjects,
// not translations). Statement context closes at `;` like the sibling
// checkers; tuple splitting reuses splitSqlTuple.
const SQL_DML_TARGET = /\b(?:INSERT\s+INTO|UPDATE)\s+"?(\w+)"?\s*\.\s*"?(\w+)"?/i;
const SQL_DML_COLS = /\bINSERT\s+INTO\s+"?(\w+)"?\s*\.\s*"?(\w+)"?\s*\(([^)]*)\)/i;
const SQL_SET_KEY_REF = /\b(\w*_key|tooltip|tooltip_title)\s*=\s*'([a-z][a-z0-9_.]*)'/gi;
const SQL_JSON_KEY_REF = /"(\w*_key|tooltip|tooltip_title)"\s*:\s*"([a-z][a-z0-9_.]*)"/g;
const I18N_REF_COL = /^(?:\w*_key|tooltip|tooltip_title)$/;

/** Scan db-meta/patches/*.sql for i18n-key references outside the module's allowlist. */
function checkSqlKeyRefs(repoRoot: string, i18nNamespaces: ReadonlySet<string> | undefined, exemptFiles: ReadonlySet<string>): Violation[] {
  const out: Violation[] = [];
  const dir = join(repoRoot, "db-meta", "patches");
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".sql") && !exemptFiles.has(f));
  } catch {
    return out; // no db-meta/patches in this repo — rule does not apply
  }
  for (const f of files) {
    const lines = readFileSync(join(dir, f), "utf8").split("\n");
    let allowed: ReadonlySet<string> | null = null;
    let refIdxs: number[] = [];
    // SET…WHERE clause tracking — a WHERE literal is a selection
    // predicate, not a written reference (the canonical repoint is
    // `SET x='job.a' WHERE x='system.b'` — flagging the WHERE half would
    // make corrective patches unwritable). `setOpen` carries the clause
    // across multi-line statements.
    let setOpen = false;
    const report = (line: number, text: string, lit: string, allowedSet: ReadonlySet<string>) => {
      const ns = lit.split(".")[0]!;
      if (!allowedSet.has(ns)) {
        out.push({
          file: `db-meta/patches/${f}`,
          line,
          rule: "i18n-sql-key-ref" as RuleId,
          text,
          hint: `i18n reference '${lit}' cites namespace '${ns}' — allowed here: {${[...allowedSet].join(", ")}} (declared i18n_namespaces, else app + the statement target's own)`,
        });
      }
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (/^\s*--/.test(line)) continue;
      const ins = line.match(SQL_DML_COLS);
      const dml = line.match(SQL_DML_TARGET);
      if (ins) {
        const table = ins[2]!.toLowerCase();
        allowed = table === "translations" ? null
          : i18nNamespaces ?? new Set(["app", sqlKeyNamespace(ins[1]!.toLowerCase())]);
        refIdxs = allowed
          ? ins[3]!.split(",")
              .map((c, idx) => ({ c: c.trim().replace(/"/g, "").toLowerCase(), idx }))
              .filter(({ c }) => I18N_REF_COL.test(c) && !NON_I18N_KEY_FIELDS.has(c))
              .map(({ idx }) => idx)
          : [];
        setOpen = false;
      } else if (dml) {
        const table = dml[2]!.toLowerCase();
        allowed = table === "translations" ? null
          : i18nNamespaces ?? new Set(["app", sqlKeyNamespace(dml[1]!.toLowerCase())]);
        refIdxs = [];
        setOpen = false;
      }
      if (allowed) {
        let m: RegExpExecArray | null;
        const setAt = line.search(/\bSET\b/i);
        const whereAt = line.search(/\bWHERE\b/i);
        SQL_SET_KEY_REF.lastIndex = 0;
        while ((m = SQL_SET_KEY_REF.exec(line))) {
          if (NON_I18N_KEY_FIELDS.has(m[1]!)) continue;
          const inSetSpan = (setAt !== -1 && m.index > setAt) || (setOpen && (setAt === -1 || m.index > setAt));
          if (!inSetSpan || (whereAt !== -1 && m.index > whereAt)) continue;
          report(i + 1, line.trim(), m[2]!, allowed);
        }
        if (setAt !== -1 || whereAt !== -1) setOpen = setAt > whereAt;
        SQL_JSON_KEY_REF.lastIndex = 0;
        while ((m = SQL_JSON_KEY_REF.exec(line))) {
          if (NON_I18N_KEY_FIELDS.has(m[1]!)) continue;
          report(i + 1, line.trim(), m[2]!, allowed);
        }
        if (refIdxs.length && line.includes("'")) {
          // Every top-level `(...)` group after `VALUES` is a candidate
          // row tuple — same scan as checkTranslationLanguageLiterals.
          const valuesPos = line.toUpperCase().indexOf("VALUES");
          const scanFrom = valuesPos >= 0 ? valuesPos : 0;
          let depth = 0, inQuote = false, tupleStart = -1;
          for (let p = scanFrom; p < line.length; p++) {
            const ch = line[p]!;
            if (inQuote) {
              if (ch === "'") { if (line[p + 1] === "'") p++; else inQuote = false; }
              continue;
            }
            if (ch === "'") { inQuote = true; continue; }
            if (ch === "(") { if (depth === 0) tupleStart = p; depth++; }
            else if (ch === ")") {
              depth--;
              if (depth === 0 && tupleStart >= 0) {
                const cells = splitSqlTuple(line.slice(tupleStart + 1, p));
                for (const idx of refIdxs) {
                  const cell = cells[idx]?.match(/^'([a-z][a-z0-9_.]*)'$/);
                  if (cell && cell[1]!.includes(".")) report(i + 1, line.trim(), cell[1]!, allowed);
                }
                tupleStart = -1;
              }
            }
          }
        }
      }
      if (allowed && /;\s*(?:--.*)?$/.test(line)) { allowed = null; refIdxs = []; }
    }
  }
  return out;
}

// seed-audit-trail — seeds bypass the DAL: a patch that INSERTs into an
// auditable entity table (isAuditable in db-meta/snapshot-entities.json)
// must write the <t>_audit rows itself, or carry `-- pb:no-audit-trail`.
const SQL_INSERT_TARGET = /\bINSERT\s+INTO\s+"?(\w+)"?\s*\.\s*"?(\w+)"?/gi;
const SQL_INSERT_AUDIT = /\bINSERT\s+INTO\s+"?(\w+)"?\s*\.\s*"?(\w+_audit)"?/gi;

/** Scan db-meta/patches/*.sql for seeds into auditable tables lacking the audit-trail write. */
function checkSeedAuditTrail(repoRoot: string, exemptFiles: ReadonlySet<string>): Violation[] {
  const out: Violation[] = [];
  const dir = join(repoRoot, "db-meta", "patches");
  let files: string[];
  let auditable: Set<string>;
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".sql") && !exemptFiles.has(f));
    const snap = JSON.parse(readFileSync(join(repoRoot, "db-meta", "snapshot-entities.json"), "utf8"));
    auditable = new Set(
      Object.entries(snap.tables ?? {})
        .filter(([, t]) => (t as { isAuditable?: boolean }).isAuditable === true)
        .map(([k]) => k.toLowerCase()),
    );
  } catch {
    return out; // no db-meta or no entity snapshot — rule does not apply
  }
  if (!auditable.size) return out;
  for (const f of files) {
    const raw = readFileSync(join(dir, f), "utf8");
    if (/--\s*pb:no-audit-trail/.test(raw)) continue;
    const auditInserts = new Set(
      [...raw.matchAll(SQL_INSERT_AUDIT)].map((m) => `${m[1]!.toLowerCase()}.${m[2]!.toLowerCase()}`),
    );
    const lines = raw.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*--/.test(line)) continue;
      SQL_INSERT_TARGET.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = SQL_INSERT_TARGET.exec(line))) {
        const schema = m[1]!.toLowerCase();
        const table = m[2]!.toLowerCase();
        if (table.endsWith("_audit")) continue;
        const fq = `${schema}.${table}`;
        if (!auditable.has(fq) || auditInserts.has(`${fq}_audit`)) continue;
        out.push({
          file: `db-meta/patches/${f}`,
          line: i + 1,
          rule: "seed-audit-trail" as RuleId,
          text: line.trim().slice(0, 120),
          hint: `${fq} is auditable — seeds must write the ${table}_audit rows (or '-- pb:no-audit-trail'); @AuditTrail never fires for SQL seeds`,
        });
      }
    }
  }
  return out;
}

// ─── main ────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith("--"));
const profile = args.find((a) => a.startsWith("--profile="))?.split("=")[1] ?? "consumer";
const includeTests = args.includes("--tests");

if (!dir) {
  console.error("usage: check-standards <srcDir> [--profile=consumer|lib|fe] [--tests]");
  process.exit(2);
}

const rules = new Set(
  profile === "lib" ? LIB_RULES : profile === "fe" ? FE_RULES : CONSUMER_RULES,
);

// Config-gated rules: `.devin/check-standards.json` in the repo root enables
// them per-repo and carries their allowPaths/appliesTo (injected onto the
// rule objects here — patterns stay fixed in code).
const cfg = loadStandardsConfig();
const cfgEnabled = new Set<RuleId>();
/** Config-declared scopes for rules whose checks are STRUCTURAL (they don't
 *  flow through `activeLineRules` — e.g. the raw-sql string scan): the
 *  allowPaths/appliesTo the repo declared, consulted at the check site. */
const cfgRuleScopes = new Map<RuleId, { allowPaths?: RegExp; appliesTo?: RegExp }>();
for (const [id, opts] of Object.entries(cfg.rules ?? {})) {
  const rid = id as RuleId;
  // Config may (a) ACTIVATE a gated rule, or (b) inject allowPaths/
  // appliesTo onto an already-active rule — the latter is how sanctioned
  // seams are declared for unsuppressible governance rules.
  const gated = GATED_RULE_IDS.has(rid);
  if (!gated && !rules.has(rid)) continue;
  // Scope regexes from the declared config — populated even when no rule
  // object exists (structural checks like raw-sql have no LINE_RULE entry).
  const scope = {
    allowPaths: opts !== true ? exactPathsRegex(opts.allowPaths) : undefined,
    appliesTo: opts !== true ? prefixRegex(opts.appliesTo) : undefined,
  };
  cfgRuleScopes.set(rid, scope);
  const rule = GATED_LINE_RULES.find((r) => r.id === rid) ?? LINE_RULES.find((r) => r.id === rid);
  if (!rule) continue;
  rule.allowPaths = scope.allowPaths ?? rule.allowPaths;
  // Code-level appliesTo is the rule's own domain (e.g. `.svelte`-only
  // display-coerce, `e2e/`-only wait-budget): config may NARROW it, never
  // erase it — `undefined` must mean "repo did not restrict", not "wipe".
  rule.appliesTo = scope.appliesTo ?? rule.appliesTo;
  if (!LINE_RULES.includes(rule)) LINE_RULES.push(rule);
  rules.add(rule.id);
  cfgEnabled.add(rule.id);
}

// Always-on governance (consumer profile): a repo may NARROW these rules'
// scope via config, but absent config must never mean "rule off" — a
// missing opt-in is an unguarded surface (e.g. a new service bootstrapped
// without check-standards.json would carry no dal-access at all).
if (profile === "consumer") {
  const defaults: { id: RuleId; allowPaths?: string[]; appliesTo?: string[] }[] = [
    { id: "dal-access", allowPaths: ["db/dal.ts", "db/dal-gateway.ts", "index.ts"] },
    { id: "layer-repo-import", appliesTo: ["controllers/"] },
    // JH's triggers-engine is the ONLY sanctioned events.* subscriber —
    // every other service defaults to zero tolerance.
    { id: "event-bus-ownership" },
  ];
  for (const d of defaults) {
    if (cfgEnabled.has(d.id)) continue;
    const rule = GATED_LINE_RULES.find((r) => r.id === d.id);
    if (!rule) continue;
    rule.allowPaths = exactPathsRegex(d.allowPaths);
    rule.appliesTo = prefixRegex(d.appliesTo);
    LINE_RULES.push(rule);
    rules.add(rule.id);
  }
}

const violations: Violation[] = [];
// i18n-key-ns — activated by `i18n_namespaces` in .devin/check-standards.json.
const i18nNamespaces = cfg.i18n_namespaces?.length ? new Set(cfg.i18n_namespaces) : undefined;

for (const file of walk(dir)) {
  if (!includeTests && isTestFile(file)) {
    const testRules = new Set([...rules].filter((id) => ALSO_TESTS_RULES.has(id)));
    if (testRules.size) violations.push(...checkFile(file, dir, testRules, i18nNamespaces, cfgRuleScopes));
    continue;
  }
  violations.push(...checkFile(file, dir, rules, i18nNamespaces, cfgRuleScopes));
}

// Remote-module surfaces (`fe/src`) are browser code inside service repos —
// the consumer profile encodes server-side contracts and would false-positive
// there, so they went unscanned for a generation of sheet panels. Scan them
// ALWAYS with the `fe` profile when the directory exists: presence, not
// config, is the trigger. srcDir stays `cwd` so findings print as
// `fe/src/<file>` and `appliesTo: ["fe/src/"]` scopes the panel rules.
const feDir = join(process.cwd(), "fe", "src");
const dirNorm = dir.replace(/\\/g, "/").replace(/\/+$/, "");
if (dirNorm !== "fe/src" && existsSync(feDir)) {
  const feRules = new Set<RuleId>([...FE_RULES, ...cfgEnabled]);
  for (const file of walk(feDir)) {
    if (!includeTests && isTestFile(file)) {
      const testRules = new Set([...feRules].filter((id) => ALSO_TESTS_RULES.has(id)));
      if (testRules.size) violations.push(...checkFile(file, process.cwd(), testRules, i18nNamespaces, cfgRuleScopes));
      continue;
    }
    violations.push(...checkFile(file, process.cwd(), feRules, i18nNamespaces, cfgRuleScopes));
  }
}

// i18n-sql-ns — repo-level scan of db-meta/patches (outside srcDir);
// always-on — the schema→namespace seed boundary is a repo invariant.
// `i18n_sql_exempt` grandfathers shipped pre-boundary patches by filename.
violations.push(...checkTranslationSeedPatches(process.cwd(), new Set(cfg.i18n_sql_exempt ?? [])));

// `i18n_lang_exempt` grandfathers shipped pre-vocabulary patches by filename.
violations.push(...checkTranslationLanguageLiterals(process.cwd(), new Set(cfg.i18n_lang_exempt ?? [])));

// i18n-sql-key-ref — *_key/tooltip REFERENCES inside DML statements may
// cite only the repo's declared i18n_namespaces (else {app, target-ns}).
// `i18n_key_ref_exempt` grandfathers shipped pre-boundary patches.
violations.push(...checkSqlKeyRefs(process.cwd(), i18nNamespaces, new Set(cfg.i18n_key_ref_exempt ?? [])));

// seed-audit-trail — repo-level scan of db-meta/patches (outside srcDir);
// always-on when db-meta/snapshot-entities.json declares auditable
// entities. `seed_audit_exempt` grandfathers shipped pre-rule patches.
violations.push(...checkSeedAuditTrail(process.cwd(), new Set(cfg.seed_audit_exempt ?? [])));

// docs-wiring — a service that self-declares a module surface must emit
// its own docs. Presence is the trigger (same contract as fe/src):
//   src/nav-declaration.ts present ⇒ package.json `generate:docs` runs
//     the emit (`--emit-docs` or a generate-page-docs/emit-docs script).
//   fe/ present ⇒ fe/vite.config.ts exists — the remote chunk entry the
//     emit resolves page facts from.
// The emit itself (createMicroservice --emit-docs) derives docs from the
// boot declaration, so this check is the last net against a service
// whose wiring was never born.
function checkDocsWiring(repoRoot: string): Violation[] {
  const out: Violation[] = [];
  const navDecl = join(repoRoot, "src", "nav-declaration.ts");
  const pkgPath = join(repoRoot, "package.json");
  if (existsSync(navDecl) && existsSync(pkgPath)) {
    try {
      // standards-exempt: ext-json — package.json cannot carry BigInt/Date
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, string>;
      };
      const gen = pkg.scripts?.["generate:docs"] ?? "";
      if (!/--emit-docs|generate-page-docs|emit-docs/.test(gen)) {
        out.push({
          file: "package.json",
          line: 1,
          rule: "docs-wiring" as RuleId,
          text: `"generate:docs": "${gen}"`,
          hint: `src/nav-declaration.ts declares a module surface but generate:docs does not run the docs emit — use \`bun src/index.ts --emit-docs\``,
        });
      }
    } catch { /* unreadable package.json — other checks will surface it */ }
  }
  const feDirExists = existsSync(join(repoRoot, "fe"));
  if (feDirExists && !existsSync(join(repoRoot, "fe", "vite.config.ts"))) {
    out.push({
      file: "fe/",
      line: 1,
      rule: "docs-wiring" as RuleId,
      text: "fe/ present without fe/vite.config.ts",
      hint: `a remote fe chunk needs a vite config with lib.entry — the docs emit resolves page facts from it`,
    });
  }
  return out;
}

// docs-wiring — repo-level: a declared module surface must emit docs.
violations.push(...checkDocsWiring(process.cwd()));

// truncated-sibling — always-on; sweeps every file in the REPO (cwd),
// not just srcDir and not just .ts — the classic victims are root files
// (AGENTS.md, package.json) and docs/, which srcDir never covers.
violations.push(...checkTruncatedSiblings(process.cwd()));

// ── baseline mode ────────────────────────────────────────────────────────────
// `.devin/check-standards-baseline.json` declares known debt so the gate can
// enforce "never add debt" mechanically: declared violations are suppressed,
// anything else fails the run. Identity = file + rule + full line text (line
// numbers deliberately excluded — insertions elsewhere must not resurrect
// hidden debt; a content edit IS a new violation). Stale entries (paid debt
// or moved lines) warn but don't fail — remove them by hand (shrinking the
// baseline is always legal; growing it is not — the write path is gone).
const BASELINE_PATH = join(process.cwd(), ".devin", "check-standards-baseline.json");
interface BaselineEntry {
  file: string;
  rule: string;
  text: string;
}
const baselineKey = (e: { file: string; rule: string; text: string }) =>
  `${e.file}${e.rule}${e.text.trim()}`;

if (args.includes("--write-baseline")) {
  // Debt declaration is IMPOSSIBLE by construction: the tool refuses to
  // write a baseline. Existing baselines are still honored (declared debt
  // is paid down per-repo), but no run can ever mint new debt entries.
  console.error(
    `check-standards: --write-baseline was removed — debt is never declared. Fix the violation, or declare a governed seam via .devin/check-standards.json allowPaths.`,
  );
  process.exit(2);
}

let baseline: BaselineEntry[] | null = null;
if (existsSync(BASELINE_PATH)) {
  try {
    baseline = (JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as { violations?: BaselineEntry[] })
      .violations ?? [];
  } catch {
    console.error(`check-standards: malformed baseline at ${BASELINE_PATH} — cannot verify debt`);
    process.exit(2);
  }
}

if (baseline) {
  const declared = new Map<string, number>();
  for (const e of baseline) declared.set(baselineKey(e), (declared.get(baselineKey(e)) ?? 0) + 1);
  const fresh: Violation[] = [];
  for (const v of violations) {
    const k = baselineKey(v);
    const n = declared.get(k) ?? 0;
    if (n > 0) declared.set(k, n - 1);
    else fresh.push(v);
  }
  const suppressed = violations.length - fresh.length;
  const stale = [...declared.values()].reduce((a, n) => a + n, 0);
  if (suppressed > 0)
    console.log(`check-standards: ${suppressed} violation(s) suppressed by baseline (declared debt)`);
  if (stale > 0)
    console.log(
      `check-standards: baseline carries ${stale} stale entr${stale === 1 ? "y" : "ies"} — paid debt or moved lines; hand-delete the stale entr${stale === 1 ? "y" : "ies"} (shrinking only, never adding)`,
    );
  violations.length = 0;
  violations.push(...fresh);
}

for (const v of violations) {
  console.log(`${v.file}:${v.line}  [${v.rule}] ${v.text.slice(0, 140)}  → ${v.hint}`);
}
if (violations.length) {
  console.error(`\ncheck-standards: ${violations.length} violation(s) [profile=${profile}]`);
  process.exit(1);
}
console.log(`check-standards: clean [profile=${profile}]`);
