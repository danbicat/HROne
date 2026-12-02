import type { FastifyInstance } from 'fastify';
import { listTransfers } from '../../services/transfer/store.ts';

// 보내기 API (export-preview, export, 삭제, 원본 다시 시작, pull API) 는 S2 가 채운다
export function registerTransferOut(server: FastifyInstance) {
  server.get('/api/transfers', async () => ({ items: listTransfers() }));
}
