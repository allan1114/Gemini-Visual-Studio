import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PromptEntry, Preset } from '../types';

const cloud = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  upsert: vi.fn(),
  sessionUserId: 'alice',
  upload: vi.fn(),
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    auth: {
      getSession: async () => ({ data: { session: { user: { id: cloud.sessionUserId } } } }),
    },
    storage: { from: () => ({ upload: cloud.upload }) },
    from: () => ({
      select: () => ({
        eq: async (_col: string, id: string) => ({
          data: cloud.rows.filter((r) => r.user_id === id),
          error: null,
        }),
        in: async (_col: string, ids: string[]) => ({
          data: cloud.rows.filter((r) => ids.includes(r.id as string)),
          error: null,
        }),
      }),
      upsert: cloud.upsert,
    }),
  }),
}));

import { StorageService } from './storageService';
import { SupabaseService } from './supabaseService';

/** Minimal IndexedDB stand-in covering the calls StorageService makes. */
function fakeDb(records: Map<string, PromptEntry>) {
  const request = (result?: unknown) => {
    const req: { result: unknown; onsuccess?: () => void } = { result };
    void Promise.resolve().then(() => req.onsuccess?.());
    return req;
  };
  const store = {
    getAll: () => request([...records.values()]),
    get: (id: string) => request(records.get(id)),
    put: (e: PromptEntry) => request(records.set(e.id, e) && e.id),
  };
  return { transaction: () => ({ objectStore: () => store }) };
}

const entry = (id: string, userId?: string) =>
  ({ id, userId, text: id, timestamp: 1, imageUrl: 'https://img/x' }) as PromptEntry;

describe('StorageService account isolation', () => {
  let local: Map<string, PromptEntry>;
  const ids = (entries: PromptEntry[]) => entries.map((e) => e.id).sort();
  const uploadedIds = () => cloud.upsert.mock.calls.map(([row]) => row.id).sort();

  beforeEach(() => {
    local = new Map(
      [entry('a1', 'alice'), entry('b1', 'bob'), entry('g1', 'anon'), entry('legacy')].map((e) => [
        e.id,
        e,
      ])
    );
    const internals = StorageService as unknown as {
      db: unknown;
      cloudRetryQueue: Map<string, PromptEntry>;
    };
    internals.db = fakeDb(local);
    internals.cloudRetryQueue.clear();
    cloud.rows = [];
    cloud.sessionUserId = 'alice';
    cloud.upsert.mockReset().mockResolvedValue({ error: null });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it("returns only the requested user's entries; ownerless ones are the guest's", async () => {
    expect(ids(await StorageService.getAllEntries('bob'))).toEqual(['b1']);
    expect(ids(await StorageService.getAllEntries('anon'))).toEqual(['g1', 'legacy']);
  });

  it("does not upload or return another account's entries on sync", async () => {
    expect(ids(await StorageService.performFullSync('bob'))).toEqual(['b1']);
    expect(uploadedIds()).toEqual(['b1']);
    expect(local.size).toBe(4);
  });

  it('keeps concurrent syncs for different users separate', async () => {
    const [a, b] = await Promise.all([
      StorageService.performFullSync('alice'),
      StorageService.performFullSync('bob'),
    ]);
    expect(ids(a)).toEqual(['a1']);
    expect(ids(b)).toEqual(['b1']);
  });

  it('retries a failed upload only for the account that owns it', async () => {
    cloud.upsert.mockResolvedValueOnce({ error: new Error('offline') });
    await StorageService.saveEntry(entry('a2', 'alice'), 'alice');
    await new Promise((r) => setTimeout(r));
    cloud.upsert.mockClear();

    await StorageService.performFullSync('bob');
    expect(uploadedIds()).toEqual(['b1']);
    await StorageService.performFullSync('alice');
    expect(uploadedIds()).toContain('a2');
  });

  it("downloads cloud entries without overwriting another account's local record", async () => {
    // a1 was copied into bob's cloud by an older version.
    cloud.rows = ['a1', 'b2'].map((id) => ({ id, user_id: 'bob', text: id, timestamp: 9 }));
    expect(ids(await StorageService.performFullSync('bob'))).toEqual(['b1', 'b2']);
    expect(local.get('a1')?.userId).toBe('alice');
  });

  it("does not upload an image into a different session user's folder", async () => {
    vi.stubGlobal('window', { atob });
    cloud.sessionUserId = 'bob';
    const url = await SupabaseService.uploadImage('alice', 'a1', 'data:image/webp;base64,AAAA');
    expect(url).toBeNull();
    expect(cloud.upload).not.toHaveBeenCalled();
  });

  it('stamps presets with their owner and hides them from the guest', async () => {
    let saved = '[]';
    vi.mocked(localStorage.getItem).mockImplementation(() => saved);
    vi.mocked(localStorage.setItem).mockImplementation((_k, v) => void (saved = v));
    await StorageService.savePreset({ prompt: 'secret' } as Preset, 'alice');
    await StorageService.savePreset({ prompt: 'guest' } as Preset, 'anon');
    expect((await StorageService.getPresets('anon')).map((p) => p.prompt)).toEqual(['guest']);
  });
});
