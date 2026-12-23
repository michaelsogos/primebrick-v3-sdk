import { describe, expect, it } from "vitest";

import { accessNamespace, effectiveModuleCode, entityPaths, validateNavDeclaration } from "../nav-declaration.js";

const link = (
  href: string,
  label_key = "chancellor.jobs.nav",
  extra: Record<string, unknown> = {},
) => ({ id: href, label_key, href, ...extra });

const baseDecl = (over: Record<string, unknown>) => ({
  route_prefixes: ["/system/chancellor"],
  access: "access.system.chancellor",
  nav: [link("/system/chancellor/job-schedules", "chancellor.jobs.nav", { default: true })],
  routes: [
    { route: "/system/chancellor/job-schedules", kind: "list", entity: "job_schedule" },
  ],
  ...over,
});

describe("access — the module namespace is mandatory", () => {
  it("rejects a declaration without module-level access", () => {
    const decl = baseDecl({});
    delete (decl as Record<string, unknown>)["access"];
    expect(validateNavDeclaration("chancellor", decl, "system")).toMatch(
      /module-level access is required.*'access\.system\.chancellor'/,
    );
  });

  it("rejects a module-level access outside the derived namespace", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({ access: "access.system.settings" }), "system"),
    ).toMatch(/module-level access must be exactly 'access\.system\.chancellor'/);
    expect(
      validateNavDeclaration("chancellor", baseDecl({ access: "access.system.chancellor.deeper" }), "system"),
    ).toMatch(/module-level access must be exactly 'access\.system\.chancellor'/);
  });

  it("rejects item-level access entirely — leaf keys are derived, never declared", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        nav: [{ id: "x", label_key: "chancellor.jobs.nav", href: "/system/chancellor/job-schedules", default: true, access: "access.system.chancellor.job-schedules" }],
      }), "system"),
    ).toMatch(/'access' is not declarable on items/);
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        routes: [{ route: "/system/chancellor/job-schedules", kind: "list", entity: "job_schedule", access: "access.system.chancellor.job-schedules" }],
      }), "system"),
    ).toMatch(/'access' is not declarable on items/);
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        sheets: [{ key: "chancellor.runDetail", component_url: "/svc/chancellor/api/v1/module-assets/s.js", access: "access.system.chancellor.runDetail" }],
      }), "system"),
    ).toMatch(/'access' is not declarable on items/);
  });
});

describe("entityPaths — the only path builder", () => {
  it("derives list/create/detail from the leaf", () => {
    expect(entityPaths("/system/chancellor", "job-schedules")).toEqual({
      list: "/system/chancellor/job-schedules",
      create: "/system/chancellor/job-schedules/create",
      detail: "/system/chancellor/job-schedules/[uuid]",
    });
    expect(entityPaths("/crm", "customers", "code").detail).toBe("/crm/customers/[code]");
  });
});

describe("R1 — list routes must end in a plural segment", () => {
  it("rejects a singular list leaf (the /system/job bug)", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        nav: [link("/system/chancellor/rule", "chancellor.rule.nav", { default: true })],
        routes: [{ route: "/system/chancellor/rule", kind: "list", entity: "job_schedule" }],
      }), "system"),
    ).toMatch(/must end in a plural segment/);
  });

  it("accepts plural leaves incl. kebab multi-word", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({}), "system"),
    ).toBeNull();
  });
});

describe("R4 — the bare prefix is a namespace, never a page", () => {
  it("rejects a route equal to a declared prefix", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        routes: [{ route: "/system/chancellor", kind: "page" }],
      }), "system"),
    ).toMatch(/must live strictly under a declared route_prefix/);
  });

  it("rejects a nav href equal to a declared prefix — the /system/ai violation", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        nav: [link("/system/chancellor", "chancellor.jobs.nav", { default: true })],
      }), "system"),
    ).toMatch(/must live strictly under a declared route_prefix/);
  });

  it("rejects a child href outside the prefixes — containment applies recursively", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        nav: [
          link("/system/chancellor/job-schedules", "chancellor.jobs.nav", { default: true }),
          {
            id: "grp",
            label_key: "chancellor.grp.nav",
            kind: "group" as const,
            children: [link("/other/escape", "chancellor.escape.nav")],
          },
        ],
      }), "system"),
    ).toMatch(/must live strictly under a declared route_prefix/);
  });
});

  it('requires kind: "group" on any node carrying children — kind is the discriminator the core algebra reads, children-presence is not the contract', () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        nav: [
          link("/system/chancellor/job-schedules", "chancellor.jobs.nav", { default: true }),
          { id: "grp", label_key: "chancellor.grp.nav", children: [link("/system/chancellor/runs", "chancellor.runs.nav")] },
        ],
        routes: [
          { route: "/system/chancellor/job-schedules", kind: "list", entity: "job_schedule" },
          { route: "/system/chancellor/runs", kind: "list", entity: "job_run" },
        ],
      }), "system"),
    ).toMatch(/kind/);
  });

describe("R5 — exactly one leaf flags default", () => {
  it("rejects zero defaults", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        nav: [link("/system/chancellor/job-schedules")],
      }), "system"),
    ).toMatch(/exactly one leaf item must flag/);
  });

  it("rejects two defaults", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        nav: [
          link("/system/chancellor/job-schedules", "chancellor.jobs.nav", { default: true }),
          link("/system/chancellor/runs", "chancellor.runs.nav", { default: true }),
        ],
        routes: [
          { route: "/system/chancellor/job-schedules", kind: "list", entity: "job_schedule" },
          { route: "/system/chancellor/runs", kind: "list", entity: "job_run" },
        ],
      }), "system"),
    ).toMatch(/exactly one leaf may be the module default/);
  });

  it("rejects a default on a parent with children", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        nav: [{
          id: "grp",
          label_key: "chancellor.grp.nav",
          default: true,
          kind: "group" as const,
          children: [link("/system/chancellor/runs", "chancellor.runs.nav")],
        }],
        routes: [
          { route: "/system/chancellor/job-schedules", kind: "list", entity: "job_schedule" },
          { route: "/system/chancellor/runs", kind: "list", entity: "job_run" },
        ],
      }), "system"),
    ).toMatch(/default can only flag a leaf item/);
  });

  it("rejects a default whose href resolves to no declared route", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        nav: [
          link("/system/chancellor/snapshots", "chancellor.snapshots.nav", { default: true }),
          link("/system/chancellor/job-schedules", "chancellor.jobs.nav"),
        ],
      }), "system"),
    ).toMatch(/default leaf's href '\/system\/chancellor\/snapshots' resolves to no declared route/);
  });

  it("accepts a default on a nested child leaf", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        nav: [
          {
            id: "grp",
            label_key: "chancellor.grp.nav",
            kind: "group" as const,
            children: [
              link("/system/chancellor/job-schedules", "chancellor.jobs.nav", { default: true }),
              link("/system/chancellor/runs", "chancellor.runs.nav"),
            ],
          },
        ],
        routes: [
          { route: "/system/chancellor/job-schedules", kind: "list", entity: "job_schedule" },
          { route: "/system/chancellor/runs", kind: "list", entity: "job_run" },
        ],
      }), "system"),
    ).toBeNull();
  });
});

describe("R3 — create/detail leaf is derived, never free-chosen", () => {
  it("rejects /new — 'create' is the single convention", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        routes: [
          { route: "/system/chancellor/job-schedules", kind: "list", entity: "job_schedule" },
          { route: "/system/chancellor/job-schedules/new", kind: "create", entity: "job_schedule" },
        ],
      }), "system"),
    ).toMatch(/must end in '\/create'/);
  });

  it("rejects a non-param detail leaf", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        routes: [
          { route: "/system/chancellor/job-schedules", kind: "list", entity: "job_schedule" },
          { route: "/system/chancellor/job-schedules/edit", kind: "detail", entity: "job_schedule" },
        ],
      }), "system"),
    ).toMatch(/must end in a '\[param\]' segment/);
  });
});

describe("R2 — leaf nav hrefs resolve to declared routes or are plural", () => {
  it("accepts a nav link to a declared page route (singular ok)", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        nav: [
          link("/system/chancellor/job-schedules", "chancellor.jobs.nav", { default: true }),
          link("/system/chancellor/dashboard", "chancellor.dash.nav"),
        ],
        routes: [
          { route: "/system/chancellor/job-schedules", kind: "list", entity: "job_schedule" },
          { route: "/system/chancellor/dashboard", kind: "page" },
        ],
      }), "system"),
    ).toBeNull();
  });

  it("rejects an undeclared singular nav leaf", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        nav: [
          link("/system/chancellor/job-schedules", "chancellor.jobs.nav", { default: true }),
          link("/system/chancellor/console", "chancellor.console.nav"),
        ],
      }), "system"),
    ).toMatch(/resolves to no declared route/);
  });

  it("accepts an undeclared but plural nav leaf — but it cannot be the default", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        nav: [
          link("/system/chancellor/job-schedules", "chancellor.jobs.nav", { default: true }),
          link("/system/chancellor/snapshots", "chancellor.snapshots.nav"),
        ],
      }), "system"),
    ).toBeNull();
  });
});

describe("lane-instance grammar — a lane-suffixed code inherits its root module surface", () => {
  const laneDecl = (over: Record<string, unknown> = {}) => ({
    route_prefixes: ["/avalon"],
    access: "access.avalon",
    nav: [link("/avalon/files/personal", "avalon.nav.files_personal", { default: true })],
    routes: [
      { route: "/avalon/files/personal", kind: "explorer", label_key: "avalon.nav.files_personal" },
    ],
    ...over,
  });

  it("accepts a lane instance rooted at its own module (avalon_drivex part_of avalon)", () => {
    expect(validateNavDeclaration("avalon_drivex", laneDecl(), "avalon")).toBeNull();
  });

  it("derives the module surface from the root, never from the lane suffix", () => {
    expect(effectiveModuleCode("avalon_drivex", "avalon")).toBe("avalon");
    expect(accessNamespace("avalon_drivex", "avalon")).toBe("access.avalon");
  });

  it("rejects a mutated non-lane code — the underscore boundary is the ownership proof", () => {
    expect(validateNavDeclaration("avalonx", laneDecl(), "avalon")).toMatch(/no other root grammar/);
    expect(effectiveModuleCode("avalonx", "avalon")).toBe("avalonx");
  });

  it("keeps system-rooted services on the nested derivation — the lane grammar does not apply", () => {
    expect(effectiveModuleCode("chancellor_drivex", "system")).toBe("chancellor_drivex");
    expect(accessNamespace("chancellor_drivex", "system")).toBe("access.system.chancellor_drivex");
  });

  it("accepts module-owned sheet keys and rejects lane-suffixed ones", () => {
    const sheet = (key: string) => ({
      sheets: [{ key, component_url: "/svc/avalon/api/v1/module-assets/storage-sheets.js", component_format: "esm-mount" }],
    });
    expect(validateNavDeclaration("avalon_drivex", laneDecl(sheet("avalon.credential_secret")), "avalon")).toBeNull();
    expect(validateNavDeclaration("avalon_drivex", laneDecl(sheet("avalon_drivex.credential_secret")), "avalon"))
      .toMatch(/namespace prefix is mandatory/);
  });
});

describe("route-level description_key + chrome", () => {
  const decl = (extra: Record<string, unknown>) => baseDecl({
    routes: [
      { route: "/system/chancellor/job-schedules", kind: "list", entity: "job_schedule" },
      { route: "/system/chancellor/dashboard", kind: "page", ...extra },
    ],
  });

  it("accepts a route-level description_key", () => {
    expect(
      validateNavDeclaration("chancellor", decl({ description_key: "chancellor.dash.desc" }), "system"),
    ).toBeNull();
  });

  it("rejects a non-string description_key", () => {
    expect(validateNavDeclaration("chancellor", decl({ description_key: 42 }), "system"))
      .toMatch(/description_key must be a non-empty i18n key/);
  });

  it("accepts chrome:'host' and chrome:'remote' on a remote route", () => {
    const remote = {
      description_key: "chancellor.dash.desc",
      component_url: "/svc/chancellor/api/v1/module-assets/console-page.js",
    };
    expect(validateNavDeclaration("chancellor", decl({ ...remote, chrome: "host" }), "system")).toBeNull();
    expect(validateNavDeclaration("chancellor", decl({ ...remote, chrome: "remote" }), "system")).toBeNull();
  });

  it("rejects an invalid chrome value and chrome:'remote' without component_url", () => {
    expect(validateNavDeclaration("chancellor", decl({ chrome: "none" }), "system"))
      .toMatch(/chrome must be 'host' or 'remote'/);
    expect(validateNavDeclaration("chancellor", decl({ chrome: "remote" }), "system"))
      .toMatch(/chrome:'remote' is only valid on remote routes/);
  });
});

describe("page_props.form — entity-form archetype declaration", () => {
  const formed = (form: unknown) => baseDecl({
    routes: [
      { route: "/system/chancellor/job-schedules", kind: "list", entity: "job_schedule" },
      {
        route: "/system/chancellor/rules/create",
        kind: "create",
        entity: "job_rule",
        page_props: { form },
      },
    ],
  });

  it("accepts a well-formed form declaration", () => {
    expect(
      validateNavDeclaration("chancellor", formed({
        fields: [
          { key: "name", span: 2 },
          { key: "event_subject", placeholder_key: "chancellor.ph" },
          { key: "enabled", default_value: true, required: true },
        ],
        validators: ["target_matches_lane"],
      }), "system"),
    ).toBeNull();
  });

  it("rejects a non-object form and a non-array fields", () => {
    expect(validateNavDeclaration("chancellor", formed("x"), "system"))
      .toMatch(/form must be an object/);
    expect(validateNavDeclaration("chancellor", formed({ fields: {} }), "system"))
      .toMatch(/fields: must be a non-empty array/);
  });

  it("rejects unknown form keys and unknown placement keys", () => {
    expect(validateNavDeclaration("chancellor", formed({ fields: [{ key: "a" }], bogus: 1 }), "system"))
      .toMatch(/unknown key 'bogus'/);
    expect(validateNavDeclaration("chancellor", formed({ fields: [{ key: "a", bogus: 1 }] }), "system"))
      .toMatch(/unknown placement key 'bogus'/);
  });

  it("rejects missing/duplicate keys and bad placement values", () => {
    expect(validateNavDeclaration("chancellor", formed({ fields: [{ span: 2 }] }), "system"))
      .toMatch(/'key' is required/);
    expect(validateNavDeclaration("chancellor", formed({ fields: [{ key: "a" }, { key: "a" }] }), "system"))
      .toMatch(/duplicate field placement/);
    expect(validateNavDeclaration("chancellor", formed({ fields: [{ key: "a", span: 0 }] }), "system"))
      .toMatch(/span must be a positive integer/);
    expect(validateNavDeclaration("chancellor", formed({ fields: [{ key: "a", required: "yes" }] }), "system"))
      .toMatch(/required must be a boolean/);
  });

  it("rejects control-contract keys hoisted to MetaColumn + non-string validators", () => {
    // widget/options_source/allow_create moved to meta.columns — a placement
    // carrying them is a hard reject naming the target, not an unknown-key.
    for (const k of ["widget", "options_source", "allow_create"]) {
      expect(validateNavDeclaration("chancellor", formed({ fields: [{ key: "a", [k]: "x" }] }), "system"))
        .toMatch(new RegExp(`'${k}' belongs on MetaColumn`));
    }
    // kind/managed/audited/uid/hidden are served MetaColumn semantics —
    // a placement declaring them authors column semantics in page layout.
    for (const k of ["kind", "managed", "audited", "uid", "hidden"]) {
      expect(validateNavDeclaration("chancellor", formed({ fields: [{ key: "a", [k]: true }] }), "system"))
        .toMatch(new RegExp(`'${k}' is served MetaColumn semantics`));
    }
    expect(validateNavDeclaration("chancellor", formed({ fields: [{ key: "a" }], validators: [42] }), "system"))
      .toMatch(/validators: must be an array of non-empty validator keys/);
  });
});

describe("nav virtual groups contract — recursive tree, strict roots, no legacy siblings", () => {
  const expectValidationError = (result: string | null, pattern: RegExp) => {
    expect(result).toEqual(expect.stringMatching(pattern));
  };

  it("rejects part_of outside the module code or system", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({}), "crm"),
    ).toMatch(/part_of.*(code|system)/);
  });

  it("rejects any extra root prefix — roots are fused, never multi-root memberships", () => {
    expectValidationError(
      validateNavDeclaration("chancellor", baseDecl({
        route_prefixes: ["/system/chancellor", "/ops/chancellor"],
      }), "system"),
      /extra root prefix|single root|must not declare additional roots/,
    );
  });

  it("rejects service declarations into the reserved /system/settings namespace", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        route_prefixes: ["/system/chancellor", "/system/settings"],
      }), "system"),
    ).toMatch(/reserved.*system\/settings|system\/settings.*reserved/);
  });

  const settingsShape = () => ({
    route_prefixes: ["/system/settings"],
    access: "access.system.settings",
    nav: [{ id: "users", label_key: "system.settings_users.nav", href: "/system/settings/users", default: true }],
    routes: [{ route: "/system/settings/users", kind: "list", entity: "user" }],
  });

  it("accepts the reserved /system/settings namespace under platform_owner — the BE-owned module declares through the same contract", () => {
    expect(
      validateNavDeclaration("settings", settingsShape(), "system", { platform_owner: true }),
    ).toBeNull();
  });

  it("rejects the identical settings shape without the capability — the reservation is a capability, never a shape property", () => {
    expect(
      validateNavDeclaration("settings", settingsShape(), "system"),
    ).toMatch(/reserved.*system\/settings|system\/settings.*reserved/);
  });

  it("never relaxes the global_settings structural id — even under platform_owner it exists only in the root projection", () => {
    expect(
      validateNavDeclaration("settings", {
        ...settingsShape(),
        nav: [
          {
            id: "global_settings",
            label_key: "system.global_settings.nav",
            kind: "group" as const,
            children: [{ id: "users", label_key: "system.settings_users.nav", href: "/system/settings/users", default: true }],
          },
        ],
      }, "system", { platform_owner: true }),
    ).toMatch(/global_settings.*reserved|reserved.*global_settings/);
  });

  it("rejects the reserved structural group id global_settings", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        nav: [
          {
            id: "global_settings",
            label_key: "chancellor.global_settings.nav",
            kind: "group" as const,
            children: [link("/system/chancellor/job-schedules", "chancellor.jobs.nav", { default: true })],
          },
        ],
      }), "system"),
    ).toMatch(/global_settings.*reserved|reserved.*global_settings/);
  });

  it("rejects legacy siblings declarations instead of normalizing them", () => {
    expectValidationError(
      validateNavDeclaration("chancellor", baseDecl({
        siblings: [
          {
            id: "settings",
            label_key: "chancellor.settings.nav",
            route_prefixes: ["/system/chancellor/settings"],
            nav: [link("/system/chancellor/settings/sequences", "chancellor.sequences.nav")],
            routes: [{ route: "/system/chancellor/settings/sequences", kind: "list", entity: "sequence" }],
          },
        ],
      }), "system"),
      /siblings.*(legacy|rejected|removed)|legacy.*siblings/,
    );
  });

  it("accepts a recursive group without href", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        nav: [
          {
            id: "operations",
            label_key: "chancellor.operations.nav",
            kind: "group" as const,
            children: [link("/system/chancellor/job-schedules", "chancellor.jobs.nav", { default: true })],
          },
        ],
      }), "system"),
    ).toBeNull();
  });

  it("rejects a recursive group that carries href", () => {
    expectValidationError(
      validateNavDeclaration("chancellor", baseDecl({
        nav: [
          {
            id: "operations",
            label_key: "chancellor.operations.nav",
            href: "/system/chancellor/job-schedules",
            kind: "group" as const,
            children: [link("/system/chancellor/job-schedules", "chancellor.jobs.nav", { default: true })],
          },
        ],
      }), "system"),
      /group.*href|hrefless group/,
    );
  });

  it("rejects a terminal leaf without href", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        nav: [
          {
            id: "operations",
            label_key: "chancellor.operations.nav",
            kind: "group" as const,
            children: [{ id: "schedules", label_key: "chancellor.jobs.nav", default: true }],
          },
        ],
      }), "system"),
    ).toMatch(/leaf.*href|href.*leaf/);
  });

  it("rejects default_operational_group pointing at reserved or missing groups", () => {
    for (const group of ["settings", "enumerators", "global_settings", "missing_group"]) {
      expectValidationError(
        validateNavDeclaration("chancellor", baseDecl({ default_operational_group: group }), "system"),
        /default_operational_group/,
      );
    }
  });
});

describe("nav virtual groups recursive default uniqueness", () => {
  it("rejects defaults on two leaves even when they live in different recursive groups", () => {
    expect(
      validateNavDeclaration("chancellor", baseDecl({
        nav: [
          {
            id: "operations",
            label_key: "chancellor.operations.nav",
            kind: "group" as const,
            children: [link("/system/chancellor/job-schedules", "chancellor.jobs.nav", { default: true })],
          },
          {
            id: "settings",
            label_key: "chancellor.settings.nav",
            kind: "group" as const,
            children: [link("/system/chancellor/settings/sequences", "chancellor.sequences.nav", { default: true })],
          },
        ],
        routes: [
          { route: "/system/chancellor/job-schedules", kind: "list", entity: "job_schedule" },
          { route: "/system/chancellor/settings/sequences", kind: "list", entity: "sequence" },
        ],
      }), "system"),
    ).toMatch(/exactly one leaf|default/);
  });
});
