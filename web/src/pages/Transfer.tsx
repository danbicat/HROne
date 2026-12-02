import { Boxes, Database, Send } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { JobDialog, OptionToggle, ReauthDialog } from '../components/Dialogs';
import type { Me } from '../components/Layout';
import { Badge, Button, Card, CopyField, Disclosure, Empty, ErrorBox, Field, IconTile, Loading, Modal, Notice, SectionHeader, Spinner, cx, toast, useAction, useConfirm } from '../components/ui';
import { api, errorText } from '../lib/api';
import { ago, bytes, dateTime } from '../lib/format';
import { setQuery, useLocation } from '../lib/router';
import { useApi } from '../lib/store';
import {
  DB_LABEL,
  IN_STATUS,
  MODE_LABEL,
  MODE_SUB,
  OUT_STATUS,
  renameKey,
  inTitle,
  resultItems,
  type ExportPreview,
  type InspectResult,
  type InStatus,
  type OutStatus,
  type PlanItem,
  type Renames,
  type TransferMode,
  type TransferView,
  summaryTitle,
} from '../lib/transfer';
import type { AppSummary, DbSummary } from './Dashboard';

/** 서버 → 옮기기 탭 */
export function TransferPanel({ me }: { me: Me }) {
  const list = useApi<{ items: TransferView[] }>('/api/transfers', { refreshOn: ['transfers'] });
  const items = list.data?.items ?? [];
  const outs = items.filter((t) => t.direction === 'out');
  const ins = items.filter((t) => t.direction === 'in');
  const [codeId, setCodeId] = useState<number | null>(null);
  const codeRow = items.find((t) => t.id === codeId);

  return (
    <div className="space-y-9">
      <SendCard me={me} reload={list.reload} onCode={setCodeId} />

      <section>
        <SectionHeader title="보낸 기록" />
        {list.error && !list.data ? (
          <ErrorBox error={list.error} onRetry={list.reload} />
        ) : list.loading && !list.data ? (
          <Loading />
        ) : outs.length ? (
          <div className="card overflow-hidden">
            {outs.map((t, i) => (
              <OutRow key={t.id} t={t} first={i === 0} reload={list.reload} onCode={setCodeId} />
            ))}
          </div>
        ) : (
          <div className="card">
            <Empty title="아직 보낸 기록이 없습니다" />
          </div>
        )}
      </section>

      <ReceiveCard me={me} reload={list.reload} />

      <section>
        <SectionHeader title="받은 기록" />
        {list.error && !list.data ? (
          <ErrorBox error={list.error} onRetry={list.reload} />
        ) : list.loading && !list.data ? (
          <Loading />
        ) : ins.length ? (
          <div className="card overflow-hidden">
            {ins.map((t, i) => (
              <InRow key={t.id} t={t} first={i === 0} reload={list.reload} />
            ))}
          </div>
        ) : (
          <div className="card">
            <Empty title="아직 받은 기록이 없습니다" />
          </div>
        )}
      </section>

      <CodeDialog open={codeId !== null} row={codeRow} onClose={() => setCodeId(null)} />
    </div>
  );
}

// ---------- 보내기 ----------

const EMPTY_PICK = { apps: [] as string[], dbs: [] as string[] };

function SendCard({ me, reload, onCode }: { me: Me; reload: () => void; onCode: (id: number) => void }) {
  const { query } = useLocation();
  // 앱/DB 상세의 "다른 서버로 옮기기" 로 들어왔으면 그 항목을 고른 채로 준비 창을 연다
  const [prep, setPrep] = useState<{ apps: string[]; dbs: string[] } | null>(() => {
    const app = query.get('app');
    const db = query.get('db');
    return app || db ? { apps: app ? [app] : [], dbs: db ? [db] : [] } : null;
  });
  const [exportTid, setExportTid] = useState<number | null>(null);
  const [exportJobId, setExportJobId] = useState<number | null>(null);
  useEffect(() => {
    if (query.get('app') || query.get('db')) {
      setQuery('app', null);
      setQuery('db', null);
    }
    // 처음 한 번만 주소의 항목을 읽는다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <Card title="다른 HROne 으로 보내기">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <p className="min-w-0 max-w-xl text-body text-muted">앱과 DB 를 데이터·환경변수·비밀값째로 다른 HROne 서버로 옮깁니다. 받는 서버에 이전 코드를 넣으면 그 서버가 직접 가져갑니다.</p>
          <Button variant="primary" icon={<Send size={15} />} onClick={() => setPrep(EMPTY_PICK)}>
            보내기 준비
          </Button>
        </div>
      </Card>
      <ExportDialog
        open={!!prep}
        init={prep ?? EMPTY_PICK}
        me={me}
        onClose={() => setPrep(null)}
        onStarted={(tid, jobId) => {
          setPrep(null);
          setExportTid(tid);
          setExportJobId(jobId);
        }}
      />
      <JobDialog
        jobId={exportJobId}
        onClose={() => setExportJobId(null)}
        onDone={(ok) => {
          reload();
          if (!ok || exportTid === null) return;
          setExportJobId(null);
          onCode(exportTid);
        }}
      />
    </>
  );
}

function PickList<T extends { slug: string }>({
  title,
  list,
  children,
}: {
  title: string;
  list: { data: T[] | null; error: string | null; loading: boolean; reload: () => void };
  children: (row: T) => ReactNode;
}) {
  let body: ReactNode;
  if (list.error && !list.data) body = <ErrorBox error={list.error} onRetry={list.reload} />;
  else if (list.loading && !list.data)
    body = (
      <div className="flex items-center gap-2 px-1 text-body text-muted">
        <Spinner size={16} />
        불러오는 중...
      </div>
    );
  else if (!list.data?.length) body = <p className="px-1 text-body text-muted">없음</p>;
  else
    body = (
      <div className="card max-h-64 overflow-y-auto">
        {list.data.map((row, i) => (
          <div key={row.slug} className={cx(i > 0 && 'hairline-t')}>
            {children(row)}
          </div>
        ))}
      </div>
    );
  return (
    <div>
      <div className="mb-2 px-1 text-footnote font-semibold text-muted">{title}</div>
      {body}
    </div>
  );
}

function PickRow({ checked, onChange, name, slug, badge }: { checked: boolean; onChange: () => void; name: string; slug: string; badge?: ReactNode }) {
  return (
    <label className="flex min-h-[48px] cursor-pointer items-center gap-3 px-4 py-2.5 transition-colors hover:bg-fill/60">
      <input type="checkbox" className="h-4 w-4 shrink-0 cursor-pointer" checked={checked} onChange={onChange} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-body">{name}</span>
        <span className="mono block truncate text-footnote text-muted">{slug}</span>
      </span>
      {badge}
    </label>
  );
}

function ExportDialog({ open, init, me, onClose, onStarted }: { open: boolean; init: { apps: string[]; dbs: string[] }; me: Me; onClose: () => void; onStarted: (tid: number, jobId: number) => void }) {
  const apps = useApi<AppSummary[]>(open ? '/api/apps' : null);
  const dbs = useApi<DbSummary[]>(open ? '/api/databases' : null);
  const [selApps, setSelApps] = useState<Set<string>>(new Set());
  const [selDbs, setSelDbs] = useState<Set<string>>(new Set());
  // 사용자가 직접 끈 제안 DB 는 다시 켜지 않는다
  const unchecked = useRef<Set<string>>(new Set());
  const [mode, setMode] = useState<TransferMode>('move');
  const [preview, setPreview] = useState<ExportPreview | null>(null);
  const [previewErr, setPreviewErr] = useState('');
  const [askOpen, setAskOpen] = useState(false);
  const seq = useRef(0);

  useEffect(() => {
    if (!open) return;
    setSelApps(new Set(init.apps));
    setSelDbs(new Set(init.dbs));
    unchecked.current = new Set();
    setMode('move');
    setPreview(null);
    setPreviewErr('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const appsArr = [...selApps];
  const dbsArr = [...selDbs];
  const key = `${open}|${appsArr.join(',')}|${dbsArr.join(',')}`;
  useEffect(() => {
    if (!open) return;
    const my = ++seq.current;
    if (!appsArr.length && !dbsArr.length) {
      setPreview(null);
      setPreviewErr('');
      return;
    }
    const t = window.setTimeout(() => {
      api
        .get<ExportPreview>(`/api/transfers/export-preview?apps=${encodeURIComponent(appsArr.join(','))}&dbs=${encodeURIComponent(dbsArr.join(','))}`)
        .then((r) => {
          if (my !== seq.current) return;
          setPreview(r);
          setPreviewErr('');
          const add = r.suggestDbs.filter((s) => !unchecked.current.has(s));
          if (add.length) setSelDbs((prev) => new Set([...prev, ...add]));
        })
        .catch((e) => {
          if (my === seq.current) setPreviewErr(errorText(e));
        });
    }, 250);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const toggleApp = (slug: string) =>
    setSelApps((prev) => {
      const n = new Set(prev);
      if (n.has(slug)) n.delete(slug);
      else n.add(slug);
      return n;
    });
  const toggleDb = (slug: string) => {
    if (selDbs.has(slug)) unchecked.current.add(slug);
    else unchecked.current.delete(slug);
    setSelDbs((prev) => {
      const n = new Set(prev);
      if (n.has(slug)) n.delete(slug);
      else n.add(slug);
      return n;
    });
  };

  const none = !appsArr.length && !dbsArr.length;

  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        title="보내기 준비"
        width={480}
        footer={
          <>
            <Button onClick={onClose}>취소</Button>
            <Button variant="primary" disabled={none} onClick={() => setAskOpen(true)}>
              다음
            </Button>
          </>
        }
      >
        <div className="space-y-6">
          <PickList title="앱" list={apps}>
            {(a) => <PickRow checked={selApps.has(a.slug)} onChange={() => toggleApp(a.slug)} name={a.name} slug={a.slug} />}
          </PickList>
          <PickList title="데이터베이스" list={dbs}>
            {(d) => <PickRow checked={selDbs.has(d.slug)} onChange={() => toggleDb(d.slug)} name={d.name} slug={d.slug} badge={<Badge tone="gray">{DB_LABEL[d.type]}</Badge>} />}
          </PickList>

          {previewErr && <ErrorBox error={previewErr} />}
          {!!preview?.warnings.length && (
            <Notice tone="yellow">
              <ul className="list-disc space-y-1 pl-4">
                {preview.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </Notice>
          )}

          <div>
            <div className="mb-2 px-1 text-footnote font-semibold text-muted">방식</div>
            <div role="radiogroup" aria-label="방식" className="card overflow-hidden">
              {(['move', 'copy'] as const).map((m, i) => (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={mode === m}
                  onClick={() => setMode(m)}
                  className={cx('flex w-full cursor-pointer items-start gap-3 px-4 py-3 text-left transition-colors hover:bg-fill/60', i > 0 && 'hairline-t')}
                >
                  <span className={cx('mt-0.5 flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border-2', mode === m ? 'border-accent' : 'border-fill-2')}>
                    {mode === m && <span className="h-2 w-2 rounded-full bg-accent" />}
                  </span>
                  <span className="min-w-0">
                    <span className="block text-body">{MODE_LABEL[m]}</span>
                    <span className="mt-0.5 block text-footnote text-muted">{MODE_SUB[m]}</span>
                  </span>
                </button>
              ))}
            </div>
          </div>
        </div>
      </Modal>
      <ReauthDialog
        open={askOpen}
        onClose={() => setAskOpen(false)}
        title="보내기 준비"
        body="선택한 앱·DB 의 데이터와 비밀값을 묶습니다."
        confirmLabel="보내기 준비"
        needTotp={me.totpEnabled}
        onConfirm={async (a) => {
          const r = await api.post<{ id: number; jobId: number }>('/api/transfers/export', {
            apps: appsArr,
            dbs: dbsArr,
            mode,
            password: a.password,
            ...(me.totpEnabled ? { totp: a.totp } : {}),
          });
          onStarted(r.id, r.jobId);
        }}
      />
    </>
  );
}

/** 이전 코드 창. 보낸 기록의 "코드 보기" 와 보내기 직후에 쓴다 */
function CodeDialog({ open, row, onClose }: { open: boolean; row: TransferView | undefined; onClose: () => void }) {
  return (
    <Modal open={open} onClose={onClose} title="이전 코드" width={520} footer={<Button variant="primary" onClick={onClose}>닫기</Button>}>
      {row?.code ? (
        <div className="space-y-4 text-body">
          <CopyField value={row.code} />
          <p className="text-fg-2">받는 서버에서 서버 → 옮기기 → 받기에 붙여 넣으세요.</p>
          <p className="text-footnote text-muted">만료: {row.expiresAt ? dateTime(row.expiresAt) : '-'}</p>
          {row.mode === 'move' && <Notice tone="yellow">원본 앱은 멈춰 있습니다. 받는 쪽에서 문제가 생기면 보낸 기록에서 '원본 다시 시작'을 누르세요.</Notice>}
        </div>
      ) : (
        <Loading />
      )}
    </Modal>
  );
}

function useDeleteTransfer(reload: () => void) {
  const confirm = useConfirm();
  const { busy, run } = useAction();
  const del = async (t: TransferView) => {
    const out = t.direction === 'out';
    if (!(await confirm({ title: '이 기록을 지울까요?', body: out ? '보낸 파일과 이전 코드가 지워집니다. 받는 서버에는 영향이 없습니다.' : '받은 기록만 지웁니다. 가져온 앱과 DB 는 그대로 남습니다.', confirm: '삭제', danger: true }))) return;
    await run(`d${t.id}`, () => api.del(`/api/transfers/${t.id}`).then(reload), '삭제했습니다');
  };
  return { busy, del };
}

function OutRow({ t, first, reload, onCode }: { t: TransferView; first: boolean; reload: () => void; onCode: (id: number) => void }) {
  const confirm = useConfirm();
  const { busy, run } = useAction();
  const { busy: delBusy, del } = useDeleteTransfer(reload);
  const st = OUT_STATUS[t.status as OutStatus];
  const restart = async () => {
    if (!(await confirm({ title: '원본 다시 시작', body: `원본 앱과 DB 를 다시 켭니다.${t.status === 'completed' ? ' 받는 서버에서 이미 가져갔습니다. 양쪽에서 같은 서비스가 돌게 됩니다.' : ''}`, confirm: '다시 시작' }))) return;
    await run(`r${t.id}`, () => api.post(`/api/transfers/${t.id}/restart-source`, {}).then(reload), '원본을 다시 시작했습니다');
  };
  return (
    <div className={cx('px-4 py-3 sm:px-5', !first && 'hairline-t')}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className={cx('truncate text-body', !t.summary && 'text-muted')}>{t.summary ? summaryTitle(t.summary) : '준비 중…'}</div>
          <div className="mt-0.5 truncate text-footnote text-muted">
            {MODE_LABEL[t.mode]} · {bytes(t.size)} · {ago(t.createdAt)}
          </div>
          {t.error && <div className="mt-1 break-words text-caption text-bad">{t.error}</div>}
        </div>
        <Badge tone={st.tone}>{st.label}</Badge>
      </div>
      {(t.code || t.canRestartSource || t.status !== 'building') && (
        <div className="mt-2 flex flex-wrap gap-2">
          {t.code && (
            <Button size="sm" variant="plain" onClick={() => onCode(t.id)}>
              코드 보기
            </Button>
          )}
          {t.canRestartSource && (
            <Button size="sm" loading={busy === `r${t.id}`} onClick={restart}>
              원본 다시 시작
            </Button>
          )}
          {t.status !== 'building' && (
            <Button size="sm" variant="danger" loading={delBusy === `d${t.id}`} onClick={() => del(t)}>
              삭제
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

// ---------- 받기 ----------

function ReceiveCard({ me, reload }: { me: Me; reload: () => void }) {
  const [code, setCode] = useState('');
  const [address, setAddress] = useState('');
  const [insp, setInsp] = useState<InspectResult | null>(null);
  const [renames, setRenames] = useState<Renames>({});
  const [start, setStart] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [askOpen, setAskOpen] = useState(false);
  const [jobId, setJobId] = useState<number | null>(null);
  const seq = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const inspectNow = async (rn: Renames, fresh: boolean) => {
    const my = ++seq.current;
    setBusy(true);
    setErr('');
    try {
      const r = await api.post<InspectResult>('/api/transfers/inspect', { code: code.trim(), ...(address.trim() ? { address: address.trim() } : {}), renames: rn });
      if (my !== seq.current) return;
      setInsp(r);
      if (fresh) setStart(r.summary.mode === 'move');
    } catch (e) {
      if (my !== seq.current) return;
      setErr(errorText(e));
      if (fresh) setInsp(null);
    } finally {
      if (my === seq.current) setBusy(false);
    }
  };

  // 새 ID 를 고치면 0.4 초 뒤 다시 미리보기 (계속 치는 동안은 기다린다)
  const rename = (k: string, value: string) => {
    const next = { ...renames, [k]: value };
    setRenames(next);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void inspectNow(next, false), 400);
  };

  const portText = (it: PlanItem) => {
    if (!insp) return '';
    const orig = it.kind === 'app' ? insp.summary.apps.find((a) => a.slug === it.from)?.port : insp.summary.dbs.find((d) => d.slug === it.from)?.port;
    if (it.portChanged) return `포트 ${orig ?? '-'} 사용 중 → 새로 배정`;
    if (it.port != null) return `포트 ${it.port}`;
    return '포트 없음';
  };

  const plan = insp?.plan;

  return (
    <>
      <Card title="다른 HROne 에서 받기">
        <div className="space-y-5">
          <Field label="이전 코드">
            <input
              className="input mono w-full"
              placeholder="HRX1.…"
              value={code}
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => {
                setCode(e.target.value);
                setInsp(null);
                setRenames({});
              }}
            />
          </Field>
          <Disclosure label="보내는 서버 주소 직접 입력">
            <Field label="보내는 서버 주소" hint="코드에 든 주소로 연결되지 않을 때만">
              <input className="input mono w-full" placeholder="http://100.x.x.x:7700" value={address} spellCheck={false} autoComplete="off" onChange={(e) => setAddress(e.target.value)} />
            </Field>
          </Disclosure>
          {err && <ErrorBox error={err} />}
          <div className="flex justify-end">
            <Button variant="primary" loading={busy} disabled={!code.trim() || busy} onClick={() => void inspectNow({}, true)}>
              확인
            </Button>
          </div>
        </div>

        {insp && plan && (
          <div className="hairline-t mt-6 space-y-6 pt-6">
            <div className="text-body text-fg-2">
              {insp.summary.source.hostname} 에서 · {MODE_LABEL[insp.summary.mode]} · {bytes(insp.summary.bundleSize)}
            </div>

            <div className="card overflow-hidden">
              {plan.items.map((it, i) => {
                const k = renameKey(it.kind, it.from);
                // 'shop' 이 'shop2' 오류에 걸리지 않게 낱말 단위로 맞춘다
                const bad = plan.errors.some((e) => e.split(/[\s:]+/).includes(it.to));
                return (
                  <div key={k} className={cx('px-4 py-3 sm:px-5', i > 0 && 'hairline-t')}>
                    <div className="flex items-center gap-3">
                      <IconTile tone={it.kind === 'app' ? 'accent' : 'gray'}>{it.kind === 'app' ? <Boxes size={16} /> : <Database size={16} />}</IconTile>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-body font-medium">{it.name}</div>
                        <div className="mono truncate text-footnote text-muted">{it.from} →</div>
                      </div>
                      {it.kind === 'db' && it.dbType && <Badge tone="gray">{DB_LABEL[it.dbType]}</Badge>}
                    </div>
                    <input
                      className="input mono mt-2.5 w-full"
                      aria-label={`${it.name} 새 ID`}
                      aria-invalid={bad}
                      value={renames[k] ?? it.to}
                      spellCheck={false}
                      autoComplete="off"
                      onChange={(e) => rename(k, e.target.value)}
                    />
                    <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-footnote text-muted">
                      <span>{portText(it)}</span>
                      {it.kind === 'db' && it.bindChanged && <span className="text-warn">접속 범위 → local</span>}
                    </div>
                  </div>
                );
              })}
            </div>

            {plan.links.length > 0 && (
              <div>
                <div className="mb-2 px-1 text-footnote font-semibold text-muted">연결</div>
                <div className="card overflow-hidden">
                  {plan.links.map((l, i) => (
                    <div key={`${l.app}-${l.db}-${i}`} className={cx('flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-2.5 text-body sm:px-5', i > 0 && 'hairline-t')}>
                      <span className="min-w-0 truncate">
                        앱 {l.app} → DB {l.db}
                      </span>
                      {l.via === 'missing' ? (
                        <Badge tone="yellow">연결 빠짐</Badge>
                      ) : (
                        <span className="text-footnote text-muted">{l.via === 'bundle' ? '함께 옮김' : '이 서버의 DB'}</span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {!!plan.warnings.length && (
              <Notice tone="yellow">
                <ul className="list-disc space-y-1 pl-4">
                  {plan.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </Notice>
            )}
            {!!plan.errors.length && (
              <Notice tone="red">
                <ul className="list-disc space-y-1 pl-4">
                  {plan.errors.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </Notice>
            )}

            <OptionToggle checked={start} onChange={setStart} label="가져온 뒤 바로 시작" sub="끄면 빌드까지만 하고 멈춘 상태로 둡니다" />

            <div className="flex justify-end">
              <Button variant="primary" disabled={plan.errors.length > 0 || busy} onClick={() => setAskOpen(true)}>
                가져오기
              </Button>
            </div>
          </div>
        )}
      </Card>

      <ReauthDialog
        open={askOpen}
        onClose={() => setAskOpen(false)}
        title="가져오기"
        body={`${plan?.items.length ?? 0}개 항목을 이 서버에 만듭니다.`}
        confirmLabel="가져오기"
        needTotp={me.totpEnabled}
        onConfirm={async (a) => {
          const r = await api.post<{ id: number; jobId: number }>('/api/transfers/import', {
            code: code.trim(),
            ...(address.trim() ? { address: address.trim() } : {}),
            renames,
            start,
            password: a.password,
            ...(me.totpEnabled ? { totp: a.totp } : {}),
          });
          setJobId(r.jobId);
        }}
      />
      <JobDialog
        jobId={jobId}
        onClose={() => setJobId(null)}
        onDone={(ok) => {
          reload();
          if (!ok) return;
          toast.ok('가져왔습니다');
          setCode('');
          setAddress('');
          setInsp(null);
          setRenames({});
        }}
      />
    </>
  );
}

function InRow({ t, first, reload }: { t: TransferView; first: boolean; reload: () => void }) {
  const { busy, del } = useDeleteTransfer(reload);
  const st = IN_STATUS[t.status as InStatus];
  const warnings = t.result?.warnings ?? [];
  return (
    <div className={cx('px-4 py-3 sm:px-5', !first && 'hairline-t')}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className={cx('truncate text-body', !resultItems(t).length && !t.summary && 'text-muted')}>{inTitle(t)}</div>
          <div className="mt-0.5 truncate text-footnote text-muted">
            {t.peer ?? '-'} · {ago(t.createdAt)}
          </div>
          {warnings.map((w, i) => (
            <div key={i} className="mt-1 break-words text-caption text-warn">
              {w}
            </div>
          ))}
          {t.error && <div className="mt-1 break-words text-caption text-bad">{t.error}</div>}
        </div>
        <Badge tone={st.tone}>{st.label}</Badge>
      </div>
      {t.status !== 'running' && (
        <div className="mt-2 flex flex-wrap gap-2">
          <Button size="sm" variant="danger" loading={busy === `d${t.id}`} onClick={() => del(t)}>
            삭제
          </Button>
        </div>
      )}
    </div>
  );
}
