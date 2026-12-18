import { supabase, auth, isNetworkError } from '../lib/supabase';
import { MaterialData } from '../data/materials';

const getTs = (m: any): number => {
  const raw = m?.updatedAt || m?.updated_at || m?.createdAt;
  if (!raw) return 0;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : 0;
};

export const subscribeToMaterials = (
  masterId: string,
  callback: (materials: MaterialData[]) => void,
  userEmail?: string
) => {
  let active = true;
  const cleanEmail = (userEmail || auth.currentUser?.email || '').trim().toLowerCase();
  let supabaseMats: MaterialData[] = [];
  let serverMats: MaterialData[] = [];
  let deletedSet = new Set<string>();
  let lastEmittedSig = '';
  let lastSyncedSig = '';

  const emitMerged = () => {
    if (!active) return;
    const map = new Map<string, MaterialData>();

    const upsert = (m: any) => {
      if (!m || !m.id || deletedSet.has(m.id)) return;
      const existing = map.get(m.id);
      if (!existing || getTs(m) > getTs(existing)) {
        map.set(m.id, m as MaterialData);
      }
    };

    serverMats.forEach(upsert);
    supabaseMats.forEach(upsert);

    const list = Array.from(map.values());
    const sig = JSON.stringify(list);
    if (sig !== lastEmittedSig) {
      lastEmittedSig = sig;
      callback(list);
    }
  };

  const fetchSupabase = async () => {
    try {
      const { data, error } = await supabase
        .from('materials')
        .select('data, updated_at')
        .eq('master_id', masterId);

      if (error) {
        console.warn("[Supabase subscribeToMaterials] Info/Error:", error);
        return;
      }

      if (active && data) {
        supabaseMats = data
          .map((item: any) => {
            const d = item.data as any;
            if (!d) return null;
            return { ...d, updatedAt: d.updatedAt || item.updated_at } as MaterialData;
          })
          .filter(Boolean) as MaterialData[];

        if (cleanEmail && supabaseMats.length > 0) {
          const toPush = supabaseMats.filter(sm => {
            if (deletedSet.has(sm.id)) return false;
            const srv = serverMats.find(s => s.id === sm.id);
            return !srv || getTs(sm) > getTs(srv);
          });
          if (toPush.length > 0) {
            const sig = toPush.map(m => `${m.id}:${getTs(m)}`).join('|');
            if (sig !== lastSyncedSig) {
              lastSyncedSig = sig;
              fetch('/api/library/materials/sync', {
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
      console.warn("[Supabase subscribeToMaterials] Exception handled gracefully:", e);
    }
  };

  const fetchServer = async () => {
    if (!active || !cleanEmail) return;
    try {
      const res = await fetch(`/api/library/materials?email=${encodeURIComponent(cleanEmail)}&masterId=${encodeURIComponent(masterId)}`);
      if (res.ok) {
        const json = await res.json();
        if (Array.isArray(json?.deletedIds)) {
          deletedSet = new Set(json.deletedIds);
        }
        if (Array.isArray(json?.items)) {
          serverMats = json.items;
          emitMerged();
        }
      }
    } catch {}
  };

  fetchServer();
  fetchSupabase();
  const pollTimer = setInterval(fetchServer, 4000);
  const onForcePoll = () => {
    fetchServer();
    fetchSupabase();
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('materials_force_poll', onForcePoll);
  }

  const channel = supabase
    .channel(`materials_sync_${masterId}`)
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'materials',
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
      window.removeEventListener('materials_force_poll', onForcePoll);
    }
    supabase.removeChannel(channel);
  };
};

export const saveMaterial = async (masterId: string, material: MaterialData) => {
  const cleanEmail = (auth.currentUser?.email || '').trim().toLowerCase();
  const nowIso = new Date().toISOString();
  const matWithTs: any = { ...material, updatedAt: nowIso };
  let serverOk = false;

  if (cleanEmail) {
    try {
      const res = await fetch('/api/library/materials', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: cleanEmail, item: matWithTs })
      });
      if (res.ok) {
        serverOk = true;
        if (typeof window !== 'undefined') window.dispatchEvent(new Event('materials_force_poll'));
      }
    } catch {}
  }

  try {
    const { error } = await supabase
      .from('materials')
      .upsert({
        id: material.id,
        master_id: masterId,
        data: matWithTs,
        updated_at: nowIso
      });

    if (error) {
      if (serverOk && isNetworkError(error)) return;
      console.error("[Supabase saveMaterial] Error:", error);
      throw error;
    }
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('materials_force_poll'));
  } catch (error) {
    if (!serverOk) console.error("[Supabase saveMaterial] Failed:", error);
  }
};

export const deleteMaterial = async (materialId: string) => {
  const cleanEmail = (auth.currentUser?.email || '').trim().toLowerCase();
  let serverOk = false;

  if (cleanEmail) {
    try {
      const res = await fetch(`/api/library/materials/${encodeURIComponent(materialId)}?email=${encodeURIComponent(cleanEmail)}`, {
        method: 'DELETE'
      });
      if (res.ok) {
        serverOk = true;
        if (typeof window !== 'undefined') window.dispatchEvent(new Event('materials_force_poll'));
      }
    } catch {}
  }

  try {
    const { error } = await supabase
      .from('materials')
      .delete()
      .eq('id', materialId);

    if (error) {
      if (serverOk && isNetworkError(error)) return;
      console.error("[Supabase deleteMaterial] Error:", error);
      throw error;
    }
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('materials_force_poll'));
  } catch (error) {
    if (!serverOk) {
      console.error("[Supabase deleteMaterial] Failed:", error);
      throw error;
    }
  }
};
