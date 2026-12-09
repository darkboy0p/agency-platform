/**
 * The ONLY thing the rest of the app knows about "where tenant databases live".
 * Moving from local Docker -> Neon -> your own server means swapping the provider,
 * not rewriting the application.
 */
export interface EnsureDatabaseInput {
  tenantId: string;
  slug: string;
}
export interface EnsuredDatabase {
  databaseName: string;
  /** Full connection string for the tenant's OWN database, using a restricted role that owns only that database.
   *  Stored encrypted; never sent to browsers. */
  connectionString: string;
}
export interface DatabaseProvider {
  readonly name: string;
  /** MUST be idempotent: calling twice for the same tenant returns the same database. */
  ensureDatabase(input: EnsureDatabaseInput): Promise<EnsuredDatabase>;
  /** Moves a database created by an older version (shared superuser) onto its own restricted role. Idempotent. */
  isolateExistingDatabase?(databaseName: string): Promise<EnsuredDatabase & { report?: { adopted: Record<string, number>; extensions: string[] } }>;
  /** Used only in tests / explicit, confirmed deletion flows. */
  dropDatabase(databaseName: string): Promise<void>;
}
