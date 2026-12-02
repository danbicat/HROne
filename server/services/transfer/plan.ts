import { fmtBytes, SLUG_RE } from '../../lib/util.ts';
import { TRANSFER_FORMAT, type ImportPlan, type LocalState, type PlanLink, type Renames, type TransferSummary } from './types.ts';

/** 가져오기 계획. 순수 함수: 이 서버의 현재 상태(local)와 이름 바꾸기(renames)만 본다 */
export function planImport(summary: TransferSummary, local: LocalState, renames: Renames): ImportPlan {
  const plan: ImportPlan = { items: [], links: [], warnings: [], errors: [] };
  if (summary.format !== TRANSFER_FORMAT) {
    plan.errors.push('보내는 서버와 HROne 버전이 맞지 않습니다. 양쪽을 최신으로 업데이트하세요');
    return plan;
  }
  const addError = (msg: string) => {
    if (!plan.errors.includes(msg)) plan.errors.push(msg);
  };
  const seen = { app: new Set<string>(), db: new Set<string>() };
  const dbTo = new Map<string, string>(); // 보내는 서버 DB slug → 이 서버 slug

  const toSlug = (kind: 'app' | 'db', from: string) => {
    const raw = renames[`${kind}:${from}`]?.trim().toLowerCase();
    return raw || from;
  };
  const checkTo = (kind: 'app' | 'db', to: string) => {
    if (!SLUG_RE.test(to)) {
      addError(`${to}: ID 는 영문 소문자로 시작하고 영문 소문자·숫자·- 로 2~24자여야 합니다`);
    } else if (kind === 'app' ? local.apps.has(to) : local.dbs.has(to)) {
      addError(kind === 'app' ? `앱 ID ${to} 가 이미 있습니다. 다른 ID 를 정하세요` : `DB ID ${to} 가 이미 있습니다. 다른 ID 를 정하세요`);
    }
    if (seen[kind].has(to)) addError(`ID ${to} 가 두 번 쓰였습니다`);
    seen[kind].add(to);
  };

  // 포트: DB 먼저, 그다음 앱. 한 세트를 공유한다
  const usedPorts = new Set(local.usedPorts);
  const takePort = (port: number | null): { port: number | null; portChanged: boolean } => {
    if (port === null) return { port: null, portChanged: false };
    if (usedPorts.has(port)) return { port: null, portChanged: true };
    usedPorts.add(port);
    return { port, portChanged: false };
  };

  for (const db of summary.dbs) {
    const to = toSlug('db', db.slug);
    checkTo('db', to);
    dbTo.set(db.slug, to);
    const p = takePort(db.port);
    const keepBind = db.bind === 'local' || db.bind === 'all';
    const bind = keepBind ? db.bind : 'local';
    if (!keepBind) plan.warnings.push(`DB ${to}: 보내는 서버 IP(${db.bind})에만 열려 있던 설정을 이 서버에서는 local 로 바꿉니다`);
    plan.items.push({
      kind: 'db',
      from: db.slug,
      to,
      name: db.name,
      dbType: db.type,
      conflict: local.dbs.has(db.slug),
      ...p,
      bind,
      bindChanged: !keepBind,
    });
  }

  for (const app of summary.apps) {
    const to = toSlug('app', app.slug);
    checkTo('app', to);
    const p = takePort(app.port);
    plan.items.push({ kind: 'app', from: app.slug, to, name: app.name, conflict: local.apps.has(app.slug), ...p });
  }

  for (const app of summary.apps) {
    const appTo = toSlug('app', app.slug);
    for (const link of app.links) {
      const bundled = summary.dbs.some((d) => d.slug === link.db);
      let via: PlanLink['via'];
      let db: string;
      if (bundled) {
        via = 'bundle';
        db = dbTo.get(link.db) ?? link.db;
      } else if (local.dbs.get(link.db) === link.dbType) {
        via = 'local';
        db = link.db;
        plan.warnings.push(`앱 ${appTo}: 함께 오지 않은 DB ${link.db} 대신 이 서버의 같은 이름 DB 에 연결합니다`);
      } else {
        via = 'missing';
        db = link.db;
        plan.warnings.push(`앱 ${appTo}: 연결된 DB ${link.db} 가 함께 오지 않아 연결을 뺍니다`);
      }
      plan.links.push({ app: appTo, db, prefix: link.prefix, via });
    }
    if (app.usesGlobalToken && !local.hasGlobalToken) {
      plan.warnings.push(`앱 ${appTo}: 보내는 서버의 전역 GitHub 토큰을 쓰던 앱입니다. 이 서버 설정에 GitHub 토큰을 넣어야 배포됩니다`);
    }
    if (app.publicUrl) {
      plan.warnings.push(`앱 ${appTo}: 공개 주소 ${app.publicUrl} 의 cloudflared 연결을 이 서버의 포트로 바꿔야 합니다`);
    }
  }

  const need = summary.bundleSize * 3;
  if (local.freeBytes < need) {
    plan.errors.push(`디스크 공간이 부족합니다 (필요 약 ${fmtBytes(need)}, 남은 공간 ${fmtBytes(local.freeBytes)})`);
  }

  return plan;
}
