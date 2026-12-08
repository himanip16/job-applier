import { api } from '../../../lib/api';

const sent = new Set<string>();
const queue = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;

export function markSeen(id: string) {
  if (sent.has(id)) return;
  sent.add(id);
  queue.add(id);
  timer ??= setTimeout(flush, 1500);
}

async function flush() {
  timer = null;
  const ids = [...queue];
  queue.clear();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    try {
      await api('/api/discovery/seen', { method: 'POST', body: JSON.stringify({ leadIds: chunk }) });
    } catch {
      chunk.forEach((id) => sent.delete(id)); // retry next time it is seen
    }
  }
}

// Flush the queue when the page is about to unload
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    if (queue.size === 0) return;
    const ids = [...queue];
    queue.clear();
    void fetch('/api/discovery/seen', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leadIds: ids }),
      keepalive: true,
    });
  });
}
