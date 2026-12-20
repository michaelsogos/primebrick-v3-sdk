/**
 * licensing compatibility matrix — curated governance table, never inference.
 *
 * Rows are dependency license families, columns are brick self-license
 * classes. Each cell is the deliberate verdict of a human curation act:
 * extending the matrix means editing this table in a commit, never guessing
 * at runtime. Ratified content: licensing-compliance-engine plan PART J B3.
 */
import type { LicenseFamily } from './engine';

export type MatrixColumn = 'oss-permissive' | 'commercial';

export type MatrixVerdict = 'allowed' | 'conditional' | 'forbidden';

export interface MatrixCell {
  verdict: MatrixVerdict;
  reason: string;
}

type GatedFamily = Exclude<LicenseFamily, 'unknown'>;

/**
 * The unknown family is NOT a row: unclassified licenses are fail-closed in
 * every column by the engine's standing gate, before the matrix is consulted.
 */
export const COMPATIBILITY_MATRIX: Record<MatrixColumn, Record<GatedFamily, MatrixCell>> = {
  'oss-permissive': {
    permissive: {
      verdict: 'allowed',
      reason: 'permissive licenses are freely combinable with permissive OSS distribution',
    },
    font: {
      verdict: 'allowed',
      reason: 'font licenses permit redistribution with notice and license text',
    },
    'weak-copyleft': {
      verdict: 'allowed',
      reason: 'file-level copyleft is compatible with permissive distribution when source-direction obligations are met',
    },
    lgpl: {
      verdict: 'allowed',
      reason: 'LGPL is compatible with permissive distribution when relinking freedom is preserved',
    },
    'strong-copyleft': {
      verdict: 'forbidden',
      reason: 'GPL/AGPL/SSPL copyleft contaminates the whole distribution and is incompatible with permissive licensing of the artifact',
    },
  },
  commercial: {
    permissive: {
      verdict: 'allowed',
      reason: 'permissive licenses explicitly permit commercial use and redistribution',
    },
    font: {
      verdict: 'conditional',
      reason: 'font redistribution in a commercial product requires notice and license-text obligations to be met',
    },
    'weak-copyleft': {
      verdict: 'conditional',
      reason: 'file-level copyleft permits commercial use but NOTICE and source-direction obligations are mandatory',
    },
    lgpl: {
      verdict: 'conditional',
      reason: 'LGPL permits commercial use but the relinking-notice obligation is mandatory — the library must remain replaceable',
    },
    'strong-copyleft': {
      verdict: 'forbidden',
      reason: 'GPL/AGPL/SSPL copyleft contaminates proprietary distribution — a commercial brick cannot ship strong-copyleft dependencies',
    },
  },
};
