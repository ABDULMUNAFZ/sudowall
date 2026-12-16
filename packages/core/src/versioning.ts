import { z } from 'zod';
import { ConfigSchema, type Config } from './config.js';
import { NewerVersionError, SudoWallError, type ErrorCode } from './errors.js';
import { EventSchema, type Event } from './events.js';
import { CONFIG_SCHEMA_VERSION, EVENT_SCHEMA_VERSION } from './primitives.js';

/** Upgrades a raw document from version `from` to `from + 1`. Must be pure. */
export type Migration = (doc: Record<string, unknown>) => Record<string, unknown>;

/** Migrations keyed by the version they upgrade from. */
export type MigrationTable = ReadonlyMap<number, Migration>;

/**
 * Event schema 2 only added optional fields, so a version 1 event is already a valid 2; schema 3
 * only added the `policy.state` event type, so a version 2 event is already a valid 3.
 */
export const EVENT_MIGRATIONS: MigrationTable = new Map([
  [1, (d) => d],
  [2, (d) => d],
]);
export const CONFIG_MIGRATIONS: MigrationTable = new Map();

const VersionedSchema = z.looseObject({ schemaVersion: z.int().positive() });

/**
 * Brings a raw document up to `targetVersion` by applying migrations in order.
 * Rejects documents from a newer version (`NewerVersionError`): they may carry meaning this build
 * cannot honour.
 */
export function migrate(
  raw: unknown,
  migrations: MigrationTable,
  targetVersion: number,
): Record<string, unknown> {
  const head = VersionedSchema.safeParse(raw);
  if (!head.success) {
    throw new SudoWallError(
      'UNSUPPORTED_SCHEMA_VERSION',
      'document has no valid "schemaVersion" (expected a positive integer)',
    );
  }
  let doc: Record<string, unknown> = head.data;
  let version = head.data.schemaVersion;
  if (version > targetVersion) {
    throw new NewerVersionError({
      what: 'schemaVersion',
      found: version,
      supported: targetVersion,
    });
  }
  while (version < targetVersion) {
    const step = migrations.get(version);
    if (step === undefined) {
      throw new SudoWallError(
        'UNSUPPORTED_SCHEMA_VERSION',
        `no migration from schemaVersion ${version}`,
      );
    }
    try {
      doc = { ...step(doc), schemaVersion: version + 1 };
    } catch (cause) {
      throw new SudoWallError(
        'MIGRATION_FAILED',
        `migration from schemaVersion ${version} failed`,
        { cause },
      );
    }
    version += 1;
  }
  return doc;
}

function parseWith<T>(
  schema: z.ZodType<T>,
  migrations: MigrationTable,
  targetVersion: number,
  code: ErrorCode,
  what: string,
  raw: unknown,
): T {
  const result = schema.safeParse(migrate(raw, migrations, targetVersion));
  if (!result.success) {
    throw new SudoWallError(code, `invalid ${what}:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}

/** Validates (and if needed migrates) a stored event. */
export function parseEvent(raw: unknown): Event {
  return parseWith(
    EventSchema,
    EVENT_MIGRATIONS,
    EVENT_SCHEMA_VERSION,
    'INVALID_EVENT',
    'event',
    raw,
  );
}

/** Validates (and if needed migrates) a gateway config document, applying defaults. */
export function parseConfig(raw: unknown): Config {
  return parseWith(
    ConfigSchema,
    CONFIG_MIGRATIONS,
    CONFIG_SCHEMA_VERSION,
    'INVALID_CONFIG',
    'config',
    raw,
  );
}
