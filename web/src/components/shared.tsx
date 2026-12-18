import { Check, Clock, Ellipsis, ExternalLink, Play, Plus, RotateCw, Square, Trash2, X } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../lib/api';
import { delayText, josa, sha } from '../lib/format';
import type { RunState } from '../lib/store';
import { Badge, Button, IconButton, Modal, cx, toast, useAction, useConfirm } from './ui';

export type DeployStatus = 'pending' | 'scheduled' | 'queued' | 'running' | 'success' | 'failed' | 'rolled_back' | 'rejected' | 'cancelled' | 'superseded';

export interface Commit {
  sha: string;
  author: string;
  date: number;
  message: string;
}

export interface Deploy {
  id: number;
  app_id: number;
  trigger: 'push' | 'webhook' | 'manual' | 'rollback' | 'initial' | 'config';
  status: DeployStatus;
  from_sha: string | null;
  to_sha: string | null;
  commits: Commit[];
  scheduled_at: number | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  triggered_by: string | null;
  approved_by: string | null;
  error: string | null;
  appSlug?: string;
  appName?: string;
}

const DS: Record<DeployStatus, { label: string; tone: 'gray' | 'green' | 'red' | 'yellow' | 'blue' | 'purple' }> = {
  pending: { label: '승인 대기', tone: 'yellow' },
  scheduled: { label: '예약됨', tone: 'blue' },
  queued: { label: '대기열', tone: 'blue' },
  running: { label: '배포 중', tone: 'purple' },
  success: { label: '성공', tone: 'green' },
  failed: { label: '실패', tone: 'red' },
  rolled_back: { label: '실패해 되돌림', tone: 'red' },
  rejected: { label: '거절됨', tone: 'gray' },
  cancelled: { label: '취소됨', tone: 'gray' },
  superseded: { label: '건너뜀', tone: 'gray' },
};

export function DeployBadge({ status }: { status: DeployStatus }) {
  const s = DS[status];
  return <Badge tone={s.tone}>{status === 'running' && <span className="pulse h-1.5 w-1.5 rounded-full bg-accent-2" />}{s.label}</Badge>;
}

export const TRIGGER: Record<Deploy['trigger'], string> = {
  push: '푸시 감지',
  webhook: '웹후크',
  manual: '수동 배포',
  rollback: '롤백',
  initial: '첫 배포',
  config: '설정 변경',
};

export function Countdown({ at }: { at: number }) {
  const [, setT] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setT((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const left = Math.max(0, Math.round((at - Date.now()) / 1000));
  return <span>{left >= 60 ? `${Math.floor(left / 60)}분 ${left % 60}초` : `${left}초`}</span>;
}

/** 승인 대기 / 예약 배포 카드 내용 + 버튼 */
export function PendingDeploy({ d, compact }: { d: Deploy; compact?: boolean }) {
  const { busy, run } = useAction();
  const head = d.commits[0];
  return (
    <div className={cx('flex flex-col gap-3 sm:flex-row sm:items-center', !compact && 'py-1')}>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-body">
          {d.appName && <span className="font-semibold">{d.appName}</span>}
          <DeployBadge status={d.status} />
        </div>
        {head && <div className="mt-0.5 truncate text-body text-fg-2">{head.message}</div>}
        {/* 누가, 어디서 어디로, 몇 개: 점 대신 간격으로 나눈다 */}
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-footnote text-muted">
          {head && <span>{head.author}</span>}
          <span className="mono">
            {sha(d.from_sha)} → {sha(d.to_sha)}
          </span>
          {d.commits.length > 1 && <span>커밋 {d.commits.length}개</span>}
        </div>
        {d.status === 'scheduled' && d.scheduled_at && (
          <div className="mt-1 flex items-center gap-1.5 text-footnote font-medium text-accent-2">
            <Clock size={13} /> <Countdown at={d.scheduled_at} /> 뒤 자동 적용
          </div>
        )}
      </div>
      {(d.status === 'pending' || d.status === 'scheduled' || d.status === 'queued') && (
        <div className="flex shrink-0 gap-2">
          {d.status !== 'queued' && (
            <Button size="sm" variant="success" icon={<Check size={14} />} loading={busy === 'ok'} onClick={() => run('ok', () => api.post(`/api/deploys/${d.id}/approve`), d.status === 'pending' ? '승인했습니다. 배포를 시작합니다' : '지금 적용합니다')}>
              {d.status === 'pending' ? '승인' : '지금 적용'}
            </Button>
          )}
          <Button size="sm" variant="ghost" icon={<X size={14} />} loading={busy === 'no'} onClick={() => run('no', () => api.post(`/api/deploys/${d.id}/reject`), d.status === 'pending' ? '거절했습니다' : '취소했습니다')}>
            {d.status === 'pending' ? '거절' : '취소'}
          </Button>
        </div>
      )}
    </div>
  );
}

/** 시작/정지/재시작 버튼 묶음 */
export function AppPower({ slug, name, state, deployed, size = 'sm' }: { slug: string; name?: string; state: RunState | null | undefined; deployed: boolean; size?: 'sm' | 'md' }) {
  const { busy, run } = useAction();
  const confirm = useConfirm();
  const act = (a: string, msg: string) => run(a, () => api.post(`/api/apps/${slug}/action`, { action: a }), msg);
  const on = state === 'running' || state === 'starting' || state === 'restarting';
  if (!deployed) return null;
  return (
    <div className="flex gap-1.5">
      {!on ? (
        <Button size={size} variant="success" icon={<Play size={14} />} loading={busy === 'start'} onClick={() => act('start', '시작했습니다')}>
          시작
        </Button>
      ) : (
        <Button
          size={size}
          variant="secondary"
          icon={<Square size={13} />}
          loading={busy === 'stop'}
          onClick={async () => {
            if (await confirm({ title: `${josa(name ?? '앱', '을', '를')} 정지할까요?`, body: '자동 배포는 새 코드를 받아 두기만 하고 앱을 시작하지 않습니다.', confirm: '정지' })) act('stop', '정지했습니다');
          }}
        >
          정지
        </Button>
      )}
      <Button size={size} variant="secondary" icon={<RotateCw size={14} />} loading={busy === 'restart'} onClick={() => act('restart', '재시작했습니다')}>
        재시작
      </Button>
    </div>
  );
}

/** 공개 주소 입력값 정리: 앞뒤 공백, 끝 / 를 지우고 https:// 가 없으면 붙인다 */
export function normalizeUrl(v: string) {
  const t = v.trim().replace(/\/+$/, '');
  if (!t) return '';
  return /^https?:\/\//i.test(t) ? t : `https://${t}`;
}

export const hostOf = (url: string) => url.replace(/^https?:\/\//i, '').replace(/\/+$/, '');

/** 정리한 공개 주소 목록: 빈 줄은 빼고 https:// 를 붙인다 */
export const cleanUrls = (v: string[]) => v.map(normalizeUrl).filter(Boolean);

/** 서버(hostnameOf)와 같은 기준: URL 의 hostname (포트·경로·대소문자 무시) */
const hostKey = (url: string) => {
  try {
    return new URL(normalizeUrl(url)).hostname.toLowerCase();
  } catch {
    return hostOf(url).split(/[/?#]/)[0].toLowerCase();
  }
};

/** 같은 호스트가 두 번 들어 있는지 (대소문자와 경로는 무시) */
export function hasDupes(urls: string[]) {
  const seen = new Set<string>();
  for (const u of cleanUrls(urls)) {
    const h = hostKey(u);
    if (seen.has(h)) return true;
    seen.add(h);
  }
  return false;
}

/** 공개 주소 여러 개를 받는 입력. 맨 위가 대표 주소 */
export function PublicUrlsInput({
  value,
  onChange,
  autoFocus,
  idPrefix,
  max = 10,
}: {
  value: string[];
  onChange: (v: string[]) => void;
  autoFocus?: boolean;
  idPrefix: string;
  max?: number;
}) {
  const rows = value.length ? value : [''];
  const set = (i: number, v: string) => onChange(rows.map((x, j) => (j === i ? v : x)));
  const keys = rows.map((r) => (normalizeUrl(r) ? hostKey(normalizeUrl(r)) : ''));
  return (
    <div className="space-y-2">
      {rows.map((r, i) => {
        const dupe = !!keys[i] && keys.indexOf(keys[i]) !== i;
        return (
          <div key={i}>
            <div className="flex items-center gap-2">
              <input
                id={`${idPrefix}-${i}`}
                className={cx('input min-w-0 flex-1', dupe && '!shadow-[0_0_0_1px_var(--color-bad)]')}
                value={r}
                onChange={(e) => set(i, e.target.value)}
                placeholder="https://app.example.com"
                inputMode="url"
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                autoFocus={autoFocus && i === 0}
                aria-invalid={dupe || undefined}
              />
              {rows.length > 1 && (
                <span className="flex w-16 shrink-0 justify-center">
                  {i === 0 ? (
                    <Badge tone="gray">대표</Badge>
                  ) : (
                    <Button size="sm" variant="plain" className="!px-2" onClick={() => onChange([rows[i], ...rows.filter((_, j) => j !== i)])}>
                      대표로
                    </Button>
                  )}
                </span>
              )}
              <IconButton title="삭제" className="hover:text-bad" onClick={() => onChange(rows.length > 1 ? rows.filter((_, j) => j !== i) : [''])}>
                <Trash2 size={15} />
              </IconButton>
            </div>
            {dupe && <div className="hint !mt-1 text-bad">같은 주소가 두 번 있습니다</div>}
          </div>
        );
      })}
      {rows.length < max && (
        <Button size="sm" variant="plain" icon={<Plus size={15} />} onClick={() => onChange([...rows, ''])}>
          주소 추가
        </Button>
      )}
    </div>
  );
}

/**
 * 목록 줄(링크) 안에서 쓰는 공개 주소. 누르면 줄의 상세 화면 대신 그 주소를 새 탭으로 연다.
 * 줄 자체가 <a> 라서 <a> 를 겹칠 수 없으니 span 으로 만든다.
 */
export function DomainLink({ url, className }: { url: string; className?: string }) {
  const open = (e: React.SyntheticEvent) => {
    e.preventDefault();
    e.stopPropagation();
    window.open(url, '_blank', 'noopener');
  };
  return (
    <span
      role="link"
      tabIndex={0}
      title={`${url} 열기`}
      onClick={open}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && open(e)}
      className={cx('inline-flex min-w-0 items-center gap-1 text-accent-2 hover:underline cursor-pointer', className)}
    >
      <span className="truncate">{hostOf(url)}</span>
      <ExternalLink size={12} className="shrink-0 opacity-70" />
    </span>
  );
}

/** 폰 목록용: "···" 를 누르면 아래에서 동작 시트가 올라온다 (AppPower 와 같은 동작) */
export function AppMenu({ slug, name, state, deployed, publicUrl }: { slug: string; name: string; state: RunState | null | undefined; deployed: boolean; publicUrl?: string }) {
  const [open, setOpen] = useState(false);
  const { run } = useAction();
  const confirm = useConfirm();
  if (!deployed && !publicUrl) return null;
  const on = state === 'running' || state === 'starting' || state === 'restarting';
  const act = (a: string, msg: string) => {
    setOpen(false);
    void run(a, () => api.post(`/api/apps/${slug}/action`, { action: a }), msg);
  };
  const item = (icon: ReactNode, label: string, onClick: () => void, tone?: 'ok') => (
    <button type="button" onClick={onClick} className="row flex w-full items-center gap-3 pl-4 text-left transition-colors active:bg-fill cursor-pointer">
      <span className={cx('flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-tile', tone === 'ok' ? 'bg-ok-dot text-white' : 'bg-fill-2 text-fg-2')}>{icon}</span>
      <span className="row-body flex min-h-[50px] flex-1 items-center pr-4 text-body">{label}</span>
    </button>
  );
  return (
    <>
      <IconButton title={`${name} 동작`} onClick={() => setOpen(true)} className="text-accent-2">
        <Ellipsis size={20} />
      </IconButton>
      <Modal open={open} onClose={() => setOpen(false)} title={name} width={420}>
        <div className="card -mx-1 overflow-hidden bg-surface-2">
          {publicUrl &&
            item(<ExternalLink size={16} />, '공개 주소 열기', () => {
              setOpen(false);
              window.open(publicUrl, '_blank', 'noopener');
            })}
          {deployed &&
            (!on
              ? item(<Play size={16} />, '시작', () => act('start', '시작했습니다'), 'ok')
              : item(<Square size={15} />, '정지', async () => {
                  setOpen(false);
                  if (await confirm({ title: `${josa(name, '을', '를')} 정지할까요?`, body: '자동 배포는 새 코드를 받아 두기만 하고 앱을 시작하지 않습니다.', confirm: '정지' })) act('stop', '정지했습니다');
                }))}
          {deployed && item(<RotateCw size={16} />, '재시작', () => act('restart', '재시작했습니다'))}
        </div>
      </Modal>
    </>
  );
}

export function modeText(mode: 'auto' | 'delay' | 'manual', delay: number) {
  return mode === 'auto' ? '바로 배포' : mode === 'delay' ? `${delayText(delay)} 뒤 배포` : '승인 후 배포';
}

export function copyText(text: string, label = '복사했습니다') {
  navigator.clipboard?.writeText(text).then(() => toast.ok(label));
}
