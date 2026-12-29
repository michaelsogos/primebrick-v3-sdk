/**
 * drift-guard — the release-chain tooth of the conformance-drift alarm
 * (W-ALARM.3, user-ratified 2026-12-28: "il blocco deve essere blocco
 * assoluto più flag").
 *
 * The verdict, verbatim ratified in DECISIONS.md (conformance-drift): the
 * TypeScript brick that generated a new contract surface CANNOT go to
 * production/main until the other languages have aligned — "se l'abbiamo
 * rilasciata per TypeScript allora l'abbiamo rilasciata anche per Python".
 *
 * Mechanics: the guard reads registry/surface-alerts.json in the fabric-spec
 * checkout (machine-maintained by extraction drift, cleared by fresh green
 * matrix measurements). It engages ONLY when the release set carries a TS
 * reference library (core/dal/sdk/ui — the contract carriers); python/rust/cs
 * releases are NEVER blocked — aligning a lane requires releasing it, the
 * train must never obstruct itself (ratified design W-ALARM.2 C.3).
 *
 * The human override is --force-drift-acknowledged: never silent — the act
 * is appended to the registry's overrides log with actor and timestamp.
 */

export interface DriftAlertsFile {
  version: number;
  alerts: { surface: string; status: string; first_detected_at: string; cases_added: string[] }[];
  overrides: { at: string; actor: string; note: string }[];
}

/** The TS reference libraries — carriers of the contract surfaces. Python
 *  and every non-TS implementation release freely by ratified design. */
export const TS_REFERENCE_REPOS: readonly string[] = ["core", "dal", "sdk", "ui"];

export function evaluateDriftGuard(args: {
  alerts: DriftAlertsFile;
  repoNames: string[];
}): { engaged: boolean; openSurfaces: string[] } {
  const engaged = args.repoNames.some((n) => TS_REFERENCE_REPOS.includes(n));
  if (!engaged) return { engaged: false, openSurfaces: [] };
  return {
    engaged: true,
    openSurfaces: args.alerts.alerts.filter((a) => a.status === "awaiting-alignment").map((a) => a.surface),
  };
}
