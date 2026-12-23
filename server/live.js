/* What the crew does, as it happens: one event stream for the Crew page (GET /api/crew/live). Tool and
   worker events carry names only; a 'log' event is the row /api/station shows as well. The page asks /api/station for the rest. */
import { bus } from './core.js';

const clients = new Set();
export function push(o) {
  if (!clients.size) return;
  const s = `data: ${JSON.stringify(o)}\n\n`;
  for (const r of clients) { if (r.writableLength > 1 << 20) r.destroy(); else r.write(s); }     // a page that stopped reading
}
bus.on('log', (row) => push({ type: 'log', row }));
bus.on('act', (a) => push({ type: 'act', ...a }));                                              // { who, tool, on, ok }
bus.on('worker', (w) => push({ type: 'worker', ...w }));                                        // { who, by, on, status }
bus.on('task', (t) => push({ type: 'task', id: t.id, who: t.pod || t.bay, on: true }));
bus.on('task-done', (t) => push({ type: 'task', id: t.id, who: t.pod || t.bay, on: false, status: t.status }));
bus.on('host', (h) => push({ type: 'engine', state: h.state }));
bus.on('approval', () => push({ type: 'approval' }));
bus.on('sandbox-approval', (a) => push({ type: 'sandbox-approval', ...a }));                  // { id, status, agent, tool }: names only
setInterval(() => { for (const r of clients) r.write(': \n\n'); }, 20_000).unref();

export function liveStream(res) {
  if (clients.size >= 12) clients.values().next().value.destroy();
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
  res.write('retry: 2000\n\n');
  clients.add(res);
  res.on('close', () => clients.delete(res));
  return true;
}
