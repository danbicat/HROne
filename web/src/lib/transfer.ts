// 옮기기 (HROne 서버 간 이전) 의 웹 쪽 타입과 표시 도우미. docs/TRANSFER.md §2, §5 와 같은 모양

export type DbKind = 'mariadb' | 'redis';
export type TransferMode = 'move' | 'copy';
export type OutStatus = 'building' | 'ready' | 'sent' | 'completed' | 'failed' | 'expired';
export type InStatus = 'running' | 'done' | 'failed';
export type BadgeTone = 'gray' | 'green' | 'red' | 'yellow' | 'blue';

export interface SummaryDb {
  slug: string;
  name: string;
  type: DbKind;
  port: number;
  bind: string;
  size: number;
}

export interface SummaryApp {
  slug: string;
  name: string;
  runtime: 'node' | 'python';
  repoUrl: string;
  branch: string;
  port: number | null;
  publicUrl: string;
  auth: 'none' | 'token' | 'deploykey';
  usesGlobalToken: boolean;
  links: { db: string; prefix: string; dbType: DbKind }[];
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

/** 받은 기록의 result (docs/TRANSFER.md §4). 진행 중이면 비어 있어 summary 로 대신 보여 준다 */
export interface InResult {
  apps?: { from: string; to: string; port: number | null }[];
  dbs?: { from: string; to: string; port: number }[];
  warnings?: string[];
  deployIds?: number[];
}

/** 결과의 앱·DB 를 한 줄로 (앱 먼저) */
export function resultItems(t: TransferView): { from: string; to: string }[] {
  return [...(t.result?.apps ?? []), ...(t.result?.dbs ?? [])];
}

/** GET /api/transfers 의 한 줄 */
export interface TransferView {
  id: number;
  direction: 'out' | 'in';
  status: OutStatus | InStatus;
  mode: TransferMode;
  size: number;
  summary: TransferSummary | null;
  peer: string | null;
  result: InResult | null;
  error: string | null;
  createdBy: string | null;
  createdAt: number;
  expiresAt: number | null;
  finishedAt: number | null;
  code: string | null;
  canRestartSource: boolean;
}

export interface PlanItem {
  kind: 'app' | 'db';
  from: string;
  to: string;
  name: string;
  dbType?: DbKind;
  conflict: boolean;
  port: number | null;
  portChanged: boolean;
  bind?: string;
  bindChanged?: boolean;
}

export interface PlanLink {
  app: string;
  db: string;
  prefix: string;
  via: 'bundle' | 'local' | 'missing';
}

export interface ImportPlan {
  items: PlanItem[];
  links: PlanLink[];
  warnings: string[];
  errors: string[];
}

/** key 'app:<slug>' | 'db:<slug>' → 새 slug */
export type Renames = Record<string, string>;

export interface ExportPreview {
  suggestDbs: string[];
  warnings: string[];
}

export interface InspectResult {
  summary: TransferSummary;
  plan: ImportPlan;
  baseUrl: string;
}

export const MODE_LABEL: Record<TransferMode, string> = { move: '옮기기', copy: '복사' };

export const MODE_SUB: Record<TransferMode, string> = {
  move: '원본 앱을 멈추고 보냅니다. 같은 서비스가 두 곳에서 돌지 않습니다 (권장)',
  copy: '원본은 그대로 둡니다',
};

export const DB_LABEL: Record<DbKind, string> = { mariadb: 'MariaDB', redis: 'Redis' };

export const OUT_STATUS: Record<OutStatus, { label: string; tone: BadgeTone }> = {
  building: { label: '준비 중', tone: 'blue' },
  ready: { label: '코드 준비됨', tone: 'blue' },
  sent: { label: '받아 감', tone: 'blue' },
  completed: { label: '완료', tone: 'green' },
  failed: { label: '실패', tone: 'red' },
  expired: { label: '만료', tone: 'gray' },
};

export const IN_STATUS: Record<InStatus, { label: string; tone: BadgeTone }> = {
  running: { label: '진행 중', tone: 'blue' },
  done: { label: '완료', tone: 'green' },
  failed: { label: '실패', tone: 'red' },
};

export const renameKey = (kind: 'app' | 'db', from: string) => `${kind}:${from}`;

/** "앱 bot, web · DB bot-db" */
export function summaryTitle(s: TransferSummary): string {
  const parts: string[] = [];
  if (s.apps.length) parts.push(`앱 ${s.apps.map((a) => a.slug).join(', ')}`);
  if (s.dbs.length) parts.push(`DB ${s.dbs.map((d) => d.slug).join(', ')}`);
  return parts.join(' · ') || '항목 없음';
}

/** 받은 기록 제목: 결과가 있으면 결과, 진행 중이면 summary 의 slug */
export function inTitle(t: TransferView): string {
  const items = resultItems(t);
  if (items.length) return items.map((i) => (i.from === i.to ? i.to : `${i.from} → ${i.to}`)).join(', ');
  if (t.summary) return [...t.summary.apps.map((a) => a.slug), ...t.summary.dbs.map((d) => d.slug)].join(', ') || '항목 없음';
  return '준비 중…';
}
