import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { viewerCanSee } from '../../../shared/constants';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { buildModel, type Model } from '../../../shared/engine';
import type { User, WorkspaceData } from '../../../shared/types';
import { api, ApiError } from './api';
import { useToast } from '../components/ui';

interface WorkspaceCtx {
  user: User;
  canEdit: boolean;
  isAdmin: boolean;
  /** Viewer layout: only the viewer pages (a real viewer, or an admin previewing the viewer view). */
  viewerView: boolean;
  /** An admin is previewing what viewers see. */
  previewingViewer: boolean;
  setPreviewingViewer: (on: boolean) => void;
  /** Whether this person may open a page (path). */
  canSee: (path: string) => boolean;
  /** In the viewer view: the talent profile whose capacity is shown (the viewer's own; chosen when previewing). */
  myTalentId: string | null;
  setPreviewTalentId: (id: string | null) => void;
  model: Model;
  data: WorkspaceData;
  live: boolean;
  /** Run an API mutation: toast the result, refresh data, and return whether it succeeded. */
  act: (fn: () => Promise<unknown>, success?: string) => Promise<boolean>;
  refresh: () => Promise<void>;
  setUser: (u: User | null) => void;
}

const Ctx = createContext<WorkspaceCtx | null>(null);

export function useWorkspace(): WorkspaceCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error('useWorkspace outside provider');
  return v;
}
export const useModel = () => useWorkspace().model;

export function WorkspaceProvider({ user, setUser, children }: { user: User; setUser: (u: User | null) => void; children: ReactNode }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [live, setLive] = useState(true);
  const [tick, setTick] = useState(0);
  const [previewingViewer, setPreview] = useState<boolean>(() => {
    try { return user.role === 'admin' && sessionStorage.getItem('eeos.previewViewer') === '1'; } catch { return false; }
  });
  const setPreviewingViewer = useCallback((on: boolean) => {
    setPreview(on);
    try { if (on) sessionStorage.setItem('eeos.previewViewer', '1'); else sessionStorage.removeItem('eeos.previewViewer'); } catch { /* private mode */ }
  }, []);
  const viewerView = user.role === 'viewer' || previewingViewer;
  const [previewTalentId, setPreviewTalentIdState] = useState<string | null>(() => { try { return sessionStorage.getItem('eeos.previewTalent'); } catch { return null; } });
  const setPreviewTalentId = useCallback((id: string | null) => {
    setPreviewTalentIdState(id);
    try { if (id) sessionStorage.setItem('eeos.previewTalent', id); else sessionStorage.removeItem('eeos.previewTalent'); } catch { /* private mode */ }
  }, []);
  const canSee = useCallback((path: string) => !viewerView || viewerCanSee(path), [viewerView]);
  const query = useQuery({ queryKey: ['workspace'], queryFn: () => api.get<WorkspaceData>('/workspace'), staleTime: 60_000 });

  // Teammates' changes: check the workspace version every few seconds (while the tab is visible)
  // and refetch only when it moved. Works on serverless hosts, which can't hold a push connection open.
  const version = query.data?.version;
  useEffect(() => {
    let stopped = false;
    const check = async () => {
      if (document.hidden) return;
      try {
        const v = await api.get<{ version: number }>('/version');
        if (stopped) return;
        setLive(true);
        if (version !== undefined && v.version !== version) qc.invalidateQueries({ queryKey: ['workspace'] });
      } catch {
        if (!stopped) setLive(false);
      }
    };
    const id = setInterval(check, 5000);
    document.addEventListener('visibilitychange', check);
    return () => { stopped = true; clearInterval(id); document.removeEventListener('visibilitychange', check); };
  }, [qc, version]);

  // "Now" moves on: recompute time-based health every minute.
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 60_000);
    return () => clearInterval(id);
  }, []);

  const model = useMemo(() => (query.data ? buildModel(query.data, new Date()) : null), [query.data, tick]); // eslint-disable-line react-hooks/exhaustive-deps

  const refresh = useCallback(async () => { await qc.invalidateQueries({ queryKey: ['workspace'] }); }, [qc]);

  const act = useCallback(async (fn: () => Promise<unknown>, success?: string) => {
    try {
      await fn();
      if (success) toast(success);
      await refresh();
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setUser(null);
      toast('⚠ ' + (e instanceof Error ? e.message : 'Something went wrong'), 'error');
      return false;
    }
  }, [refresh, toast, setUser]);

  if (query.error) return <div className="empty-state">Couldn't load the workspace: {(query.error as Error).message}</div>;
  if (!model || !query.data) return <div className="empty-state">Loading EEOS…</div>;

  return (
    <Ctx.Provider value={{ user, canEdit: !viewerView && user.role !== 'viewer', isAdmin: !viewerView && user.role === 'admin', viewerView, previewingViewer, setPreviewingViewer, canSee,
      myTalentId: previewingViewer ? (previewTalentId ?? query.data.me?.talentId ?? null) : (query.data.me?.talentId ?? null), setPreviewTalentId, model, data: query.data, live, act, refresh, setUser }}>
      {children}
    </Ctx.Provider>
  );
}

/** navigate() that ignores pages this person can't open (viewers). */
export function useGo() {
  const navigate = useNavigate();
  const { canSee } = useWorkspace();
  return useCallback((path: string) => { if (canSee(path)) navigate(path); }, [navigate, canSee]);
}
