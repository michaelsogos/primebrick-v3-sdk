import { fileExists, readTextFile } from "../fs-bun/fs-bun.js";
import { joinPath } from "../path/path-utils.js";
import { extJsonParse } from "../json/ext-json.js";
import type { LicensingState, LicensingSummary } from "./service-lifecycle-subjects.js";

const BASELINE_OBLIGATIONS = new Set(["notice", "license-text"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validPackages(value: unknown): value is Record<string, unknown>[] {
  return (
    Array.isArray(value) &&
    value.every(
      (pkg) =>
        isRecord(pkg) &&
        (pkg.obligations === undefined ||
          (Array.isArray(pkg.obligations) && pkg.obligations.every((o) => typeof o === "string"))) &&
        (pkg.resolution === undefined ||
          pkg.resolution === "declared" ||
          pkg.resolution === "license-file" ||
          pkg.resolution === "registry" ||
          pkg.resolution === "overlay" ||
          pkg.resolution === "assertion") &&
        (pkg.policyVerdict === undefined || pkg.policyVerdict === "allowed" || pkg.policyVerdict === "conditional"),
    )
  );
}

export function summarizeLicensingManifest(manifest: unknown): LicensingSummary | undefined {
  if (!isRecord(manifest)) return undefined;
  const packagesValue = manifest.packages;
  if (!validPackages(packagesValue)) return undefined;
  if (
    manifest.selfLicenseState !== undefined &&
    manifest.selfLicenseState !== "undeclared" &&
    manifest.selfLicenseState !== "invalid-declaration"
  ) {
    return undefined;
  }
  if (
    manifest.selfLicense !== undefined &&
    (typeof manifest.selfLicense !== "string" || manifest.selfLicense.length === 0)
  ) {
    return undefined;
  }

  const packages = packagesValue;
  const declaredState = manifest.selfLicenseState;
  const hasConditionalVerdict = packages.some((pkg) => pkg.policyVerdict === "conditional");
  const hasExtraObligations = packages.some((pkg) =>
    ((pkg.obligations as string[] | undefined) ?? []).some((obligation) => !BASELINE_OBLIGATIONS.has(obligation)),
  );

  const state: LicensingState =
    declaredState === "undeclared" || declaredState === "invalid-declaration"
      ? declaredState
      : hasConditionalVerdict || hasExtraObligations
        ? "compliant-with-obligations"
        : "compliant";

  const declaredLicense = typeof manifest.selfLicense === "string" && manifest.selfLicense.length > 0
    ? manifest.selfLicense
    : undefined;
  const selfLicense = declaredLicense ?? (declaredState === undefined ? "MIT" : undefined);

  return {
    ...(selfLicense ? { self_license: selfLicense } : {}),
    state,
    deps_total: packages.length,
    deps_violations: 0,
    deps_asserted: packages.filter((pkg) => pkg.resolution === "assertion").length,
    obligations_count: packages.filter((pkg) => Array.isArray(pkg.obligations) && pkg.obligations.length > 0).length,
  };
}

export async function readLicensingSummary(cwd = process.cwd()): Promise<LicensingSummary | undefined> {
  try {
    const manifestPath = joinPath(cwd, "licensing-manifest.json");
    if (!(await fileExists(manifestPath))) return undefined;
    return summarizeLicensingManifest(extJsonParse(await readTextFile(manifestPath)));
  } catch {
    return undefined;
  }
}
