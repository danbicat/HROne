import type { FastifyInstance } from 'fastify';
import { hostnameOf, hostsOf } from '../../lib/publicurls.ts';
import type { App } from '../../lib/types.ts';
import * as apps from '../../services/apps.ts';
import * as cloudflare from '../../services/cloudflare.ts';
import { HttpError } from '../../lib/util.ts';
import { actor } from '../auth.ts';

/** 앱의 Cloudflare 상태 응답 모양 (토큰은 포함하지 않는다). 대표 주소 필드는 예전 그대로, 주소별 상태는 hosts */
export async function appCloudflare(app: App) {
  return cloudflare.appStatuses({ slug: app.slug, port: app.config.port, publicUrls: app.config.publicUrls });
}

export function registerCloudflare(server: FastifyInstance) {
  server.get('/api/cloudflare/status', async () => cloudflare.status());

  server.get('/api/apps/:slug/cloudflare', async (req) => {
    const { slug } = req.params as { slug: string };
    return appCloudflare(apps.getApp(slug));
  });

  // hostname 이 있으면 그 주소만, 없으면 모든 주소를 차례로 연결한다. 첫 실패에서 멈추고 되돌리지는 않는다
  server.post('/api/apps/:slug/cloudflare/sync', async (req) => {
    const { slug } = req.params as { slug: string };
    const body = (req.body ?? {}) as { hostname?: unknown };
    const app = apps.getApp(slug);
    const hosts = hostsOf(app.config.publicUrls);
    if (!hosts.length) throw new HttpError(400, '공개 주소가 없습니다');
    let targets = hosts;
    if (typeof body.hostname === 'string' && body.hostname.trim()) {
      const wanted = hostnameOf(body.hostname) ?? body.hostname.trim().toLowerCase();
      if (!hosts.includes(wanted)) throw new HttpError(400, `이 앱의 공개 주소가 아닙니다: ${body.hostname.trim()}`);
      targets = [wanted];
    }
    for (const host of targets) {
      await cloudflare.publish({ slug, port: app.config.port }, host, actor(req), { previousPort: app.config.port });
    }
    return appCloudflare(apps.getApp(slug));
  });
}
