/**
 * DataSheet — The semantic projection of a business entity.
 * 
 * Used to transform transactional data into a prose-based, 
 * embeddable format optimized for high-level AI reasoning 
 * and semantic vector search.
 */

export interface DataSheet {
  /** The unique identifier of the source entity (e.g., UUID) */
  entity_id: string;

  /** The name of the entity class (e.g., 'Customer') */
  entity_type: string;

  /** 
   * The deterministically generated prose. 
   * This is the text that gets embedded into the Vector DB.
   */
  prose: string;

  /** 
   * Structured metadata extracted from the entity for 
   * semantic filtering and hybrid queries. 
   */
  metadata: Record<string, any>;

  /** Version of the data sheet for synchronization and cache invalidation */
  version: number;

  /** Timestamp of generation (UTC) */
  timestamp: number;
}
