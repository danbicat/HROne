import type { AppConfig, AppSecrets, DbConfig, DbSecrets, DbType, DesiredState, EnvVar, Runtime } from '../../lib/types.ts';

export const TRANSFER_FORMAT = 1;
export const TRANSFER_TTL_MS = 24 * 3600_000;
export type TransferMode = 'move' | 'copy';
export type TransferDirection = 'out' | 'in';
export type OutStatus = 'building' | 'ready' | 'sent' | 'completed' | 'failed' | 'expired';
export type InStatus = 'running' | 'done' | 'failed';

export interface ManifestDb {
  slug: string;
  name: string;
  type: DbType;
  config: DbConfig;
  secrets: DbSecrets;
  dump: string; // 'dbs/<slug>.sql.gz' | 'dbs/<slug>.rdb.gz'
  size: number; // dump bytes
}
export interface ManifestApp {
  slug: string;
  name: string;
  config: AppConfig;
  env: EnvVar[];
  secrets: AppSecrets;
  deployedSha: string | null;
  desiredState: DesiredState;
  links: { db: string; prefix: string }[]; // db = source DB slug
  deployKey: { private: string; public: string } | null;
  archive: string; // 'apps/<slug>.tar.gz'
  size: number; // archive bytes
}
export interface TransferManifest {
  format: 1;
  createdAt: number;
  source: { hostname: string; version: string };
  mode: TransferMode;
  dbs: ManifestDb[];
  apps: ManifestApp[];
}

// 비밀이 없는 요약. A 의 transfers.summary 에 저장되고 B 가 받기 전에 본다.
export interface SummaryDb {
  slug: string;
  name: string;
  type: DbType;
  port: number;
  bind: string;
  size: number;
}
export interface SummaryApp {
  slug: string;
  name: string;
  runtime: Runtime;
  repoUrl: string;
  branch: string;
  port: number | null;
  publicUrl: string;
  auth: AppConfig['auth'];
  usesGlobalToken: boolean; // auth === 'token' && secrets.gitToken === ''
  links: { db: string; prefix: string; dbType: DbType }[];
  size: number;
}
export interface TransferSummary {
  format: 1;
  createdAt: number;
  source: { hostname: string; version: string };
  mode: TransferMode;
  bundleSize: number;
  dbs: SummaryDb[];
  apps: SummaryApp[];
}

export interface PlanItem {
  kind: 'app' | 'db';
  from: string; // 보내는 서버 slug
  to: string; // 이 서버의 slug (이름 바꿈 또는 같음)
  name: string;
  dbType?: DbType;
  conflict: boolean; // 이 서버에 from 이 이미 있음
  port: number | null; // 유지한 원래 포트. 새로 잡아야 하면 null
  portChanged: boolean;
  bind?: string; // db 만: 최종 bind
  bindChanged?: boolean;
}
export interface PlanLink {
  app: string;
  db: string;
  prefix: string;
  via: 'bundle' | 'local' | 'missing';
} // app/db = 이 서버의 slug
export interface ImportPlan {
  items: PlanItem[];
  links: PlanLink[];
  warnings: string[];
  errors: string[];
}
export interface LocalState {
  apps: Set<string>;
  dbs: Map<string, DbType>;
  usedPorts: Set<number>;
  hasGlobalToken: boolean;
  freeBytes: number;
}
/** 키는 'app:<slug>' 또는 'db:<slug>', 값은 새 slug */
export type Renames = Record<string, string>;

/** transfers 테이블 한 행 (snake_case). JSON 열은 문자열 그대로 둔다 */
export interface TransferRow {
  id: number;
  direction: TransferDirection;
  status: OutStatus | InStatus;
  mode: TransferMode;
  auth_hash: string | null;
  code_enc: string | null;
  file: string | null;
  size: number;
  summary: string;
  source_state: string;
  peer: string | null;
  result: string;
  error: string | null;
  created_by: string | null;
  created_at: number;
  expires_at: number | null;
  finished_at: number | null;
}

/** GET /api/transfers 가 주는 한 행 (camelCase) */
export interface TransferView {
  id: number;
  direction: TransferDirection;
  status: OutStatus | InStatus;
  mode: TransferMode;
  size: number;
  summary: TransferSummary | null;
  peer: string | null;
  result: object | null;
  error: string | null;
  createdBy: string | null;
  createdAt: number;
  expiresAt: number | null;
  finishedAt: number | null;
  code: string | null;
  canRestartSource: boolean;
}
