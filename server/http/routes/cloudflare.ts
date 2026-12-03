import type { FastifyInstance } from 'fastify';
import type { App } from '../../lib/types.ts';
import * as apps from '../../services/apps.ts';
import * as cloudflare from '../../services/cloudflare.ts';
import { HttpError } from '../../lib/util.ts';
import { actor } from '../auth.ts';

/** 앱의 Cloudflare 상태 응답 모양 (토큰은 포함하지 않는다) */
export async function appCloudflare(app: App) {
  return cloudflare.appStatus({ slug: app.slug, port: app.config.port, publicUrl: app.config.publicUrl });
}

export function registerCloudflare(server: FastifyInstance) {
  server.get('/api/cloudflare/status', async () => cloudflare.status());

  server.get('/api/apps/:slug/cloudflare', async (req) => {
    const { slug } = req.params as { slug: string };
    return appCloudflare(apps.getApp(slug));
  });

  server.post('/api/apps/:slug/cloudflare/sync', async (req) => {
    const { slug } = req.params as { slug: string };
    const app = apps.getApp(slug);
    const host = cloudflare.hostnameOf(app.config.publicUrl);
    if (!host) throw new HttpError(400, '공개 주소가 없습니다');
    await cloudflare.publish({ slug, port: app.config.port }, host, actor(req), { previousPort: app.config.port });
    return appCloudflare(apps.getApp(slug));
  });
}
