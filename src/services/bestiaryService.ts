import { supabase, auth, isNetworkError } from "../lib/supabase";
import { BestiaryMonster } from "../types";

const getTs = (m: any): number => {
  const raw = m?.updatedAt || m?.updated_at || m?.createdAt;
  if (!raw) return 0;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : 0;
};

export const saveMonsterToBestiary = async (monster: BestiaryMonster) => {
  if (!auth.currentUser) return;
  const cleanEmail = (auth.currentUser.email || '').trim().toLowerCase();
  const nowIso = new Date().toISOString();
  const fullData: BestiaryMonster & { updatedAt?: string } = {
    ...monster,
    masterId: auth.currentUser.uid,
    createdAt: monster.createdAt || nowIso,
    updatedAt: nowIso
  };
  let serverOk = false;

  if (cleanEmail) {
    try {
      const res = await fetch('/api/library/bestiary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: cleanEmail, item: fullData })
      });
      if (res.ok) {
        serverOk = true;
        if (typeof window !== 'undefined') window.dispatchEvent(new Event('bestiary_force_poll'));
      }
    } catch {}
  }

  try {
    const { error } = await supabase
      .from('bestiary')
      .upsert({
        id: monster.id,
        master_id: auth.currentUser.uid,
        name: monster.name || 'Sem Nome',
        data: fullData,
        updated_at: nowIso
      });

    if (error) {
      if (serverOk && isNetworkError(error)) return;
      console.error("[Supabase saveMonsterToBestiary] Error:", error);
      throw error;
    }
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('bestiary_force_poll'));
  } catch (error) {
    if (!serverOk) console.error("[Supabase saveMonsterToBestiary] Failed:", error);
  }
};

export const deleteMonsterFromBestiary = async (monsterId: string) => {
  if (!auth.currentUser) return;
  const cleanEmail = (auth.currentUser.email || '').trim().toLowerCase();
  let serverOk = false;

  if (cleanEmail) {
    try {
      const res = await fetch(`/api/library/bestiary/${encodeURIComponent(monsterId)}?email=${encodeURIComponent(cleanEmail)}`, {
        method: 'DELETE'
      });
      if (res.ok) {
        serverOk = true;
        if (typeof window !== 'undefined') window.dispatchEvent(new Event('bestiary_force_poll'));
      }
    } catch {}
  }

  try {
    const { error } = await supabase
      .from('bestiary')
      .delete()
      .eq('id', monsterId);

    if (error) {
      if (serverOk && isNetworkError(error)) return;
      console.error("[Supabase deleteMonsterFromBestiary] Error:", error);
      throw error;
    }
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('bestiary_force_poll'));
  } catch (error) {
    if (!serverOk) {
      console.error("[Supabase deleteMonsterFromBestiary] Failed:", error);
      throw error;
    }
  }
};

export const subscribeToBestiary = (masterId: string, callback: (monsters: BestiaryMonster[]) => void) => {
  if (!masterId) {
    callback([]);
    return () => {};
  }

  let active = true;
  const cleanEmail = (auth.currentUser?.email || '').trim().toLowerCase();
  let supabaseMonsters: BestiaryMonster[] = [];
  let serverMonsters: BestiaryMonster[] = [];
  let deletedSet = new Set<string>();
  let hasLoadedServer = false;
  let lastEmittedSig = '';
  let lastSyncedSig = '';

  const emitMerged = () => {
    if (!active) return;
    const map = new Map<string, BestiaryMonster>();

    const upsert = (m: any) => {
      if (!m || !m.id || deletedSet.has(m.id)) return;
      const existing = map.get(m.id);
      if (!existing || getTs(m) > getTs(existing)) {
        map.set(m.id, m as BestiaryMonster);
      }
    };

    serverMonsters.forEach(upsert);
    supabaseMonsters.forEach(upsert);

    const list = Array.from(map.values()).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    // Wait until server check completes before returning empty list so we don't trigger unnecessary auto-seeding
    if (list.length === 0 && cleanEmail && !hasLoadedServer) {
      return;
    }

    const sig = JSON.stringify(list);
    if (sig !== lastEmittedSig) {
      lastEmittedSig = sig;
      callback(list);
    }
  };

  const fetchSupabase = async () => {
    try {
      const { data, error } = await supabase
        .from('bestiary')
        .select('data, updated_at')
        .eq('master_id', masterId)
        .order('name', { ascending: true });

      if (error) {
        console.warn("[Supabase subscribeToBestiary] Info fetching:", error);
        return;
      }

      if (active && data) {
        supabaseMonsters = data
          .map((item: any) => {
            const d = item.data as any;
            if (!d) return null;
            return { ...d, updatedAt: d.updatedAt || item.updated_at } as BestiaryMonster;
          })
          .filter(Boolean) as BestiaryMonster[];

        if (cleanEmail && supabaseMonsters.length > 0 && hasLoadedServer) {
          const toPush = supabaseMonsters.filter(sm => {
            if (deletedSet.has(sm.id)) return false;
            const srv = serverMonsters.find(s => s.id === sm.id);
            return !srv || getTs(sm) > getTs(srv);
          });
          if (toPush.length > 0) {
            const sig = toPush.map(m => `${m.id}:${getTs(m)}`).join('|');
            if (sig !== lastSyncedSig) {
              lastSyncedSig = sig;
              fetch('/api/library/bestiary/sync', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: cleanEmail, masterId, items: toPush })
              }).catch(() => {});
            }
          }
        }
        emitMerged();
      }
    } catch (e) {
      console.warn("[Supabase subscribeToBestiary] Exception handled gracefully:", e);
    }
  };

  const fetchServer = async () => {
    if (!active || !cleanEmail) return;
    try {
      const res = await fetch(`/api/library/bestiary?email=${encodeURIComponent(cleanEmail)}&masterId=${encodeURIComponent(masterId)}`);
      if (res.ok) {
        const json = await res.json();
        if (Array.isArray(json?.deletedIds)) {
          deletedSet = new Set(json.deletedIds);
        }
        if (Array.isArray(json?.items)) {
          serverMonsters = json.items;
        }
        hasLoadedServer = true;
        emitMerged();
      }
    } catch {
      hasLoadedServer = true;
    }
  };

  fetchServer();
  fetchSupabase();
  const pollTimer = setInterval(fetchServer, 4000);
  const onForcePoll = () => {
    fetchServer();
    fetchSupabase();
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('bestiary_force_poll', onForcePoll);
  }

  const channel = supabase
    .channel(`bestiary_sync_${masterId}`)
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'bestiary',
        filter: `master_id=eq.${masterId}`
      },
      () => {
        fetchSupabase();
      }
    )
    .subscribe();

  return () => {
    active = false;
    clearInterval(pollTimer);
    if (typeof window !== 'undefined') {
      window.removeEventListener('bestiary_force_poll', onForcePoll);
    }
    supabase.removeChannel(channel);
  };
};

export const saveMonstersBatch = async (monsters: BestiaryMonster[]) => {
  if (!auth.currentUser) return;
  const masterId = auth.currentUser.uid;
  const cleanEmail = (auth.currentUser.email || '').trim().toLowerCase();
  const nowIso = new Date().toISOString();
  let serverOk = false;

  const fullMonsters = monsters.map(monster => ({
    ...monster,
    masterId,
    createdAt: monster.createdAt || nowIso,
    updatedAt: nowIso
  }));

  if (cleanEmail && fullMonsters.length > 0) {
    try {
      const res = await fetch('/api/library/bestiary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: cleanEmail, items: fullMonsters })
      });
      if (res.ok) {
        serverOk = true;
        if (typeof window !== 'undefined') window.dispatchEvent(new Event('bestiary_force_poll'));
      }
    } catch {}
  }

  try {
    const itemsToInsert = fullMonsters.map(full => ({
      id: full.id,
      master_id: masterId,
      name: full.name || 'Sem Nome',
      data: full,
      updated_at: nowIso
    }));

    const { error } = await supabase
      .from('bestiary')
      .upsert(itemsToInsert);

    if (error) {
      if (serverOk && isNetworkError(error)) return;
      console.error("[Supabase saveMonstersBatch] Error:", error);
      throw error;
    }
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('bestiary_force_poll'));
  } catch (error) {
    if (!serverOk) {
      console.error("[Supabase saveMonstersBatch] Failed:", error);
      throw error;
    }
  }
};
