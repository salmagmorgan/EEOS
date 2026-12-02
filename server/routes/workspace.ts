import fs from 'node:fs';
import { Router } from 'express';
import { z } from 'zod';
import { buildModel } from '../../shared/engine.js';
import { stageLabel, toCsv } from '../../shared/schedule.js';
import type { SeedFile } from '../../shared/types.js';
import { requireRole, talentLink } from '../auth.js';
import { type DB, loadSeed } from '../db.js';
import { HttpError, auditPeople, lastUndoable, listAudit, readVersion, readWorkspace, undo } from '../store.js';
import { parse, route, me } from './util.js';

export function workspaceRoutes(db: DB, opts: { demoSeedPath: string }): Router {
  const r = Router();
  const viewer = requireRole('viewer');

  // Viewers get only what their pages show: no meeting notes, milestones or financials.
  // Viewers see only their own capacity: other people's personal details are left out.
  r.get('/workspace', viewer, route(async (req) => {
    const w = await readWorkspace(db);
    const meLink = await talentLink(db, me(req));
    if (req.user?.role !== 'viewer') return { ...w, me: meLink };
    const mine = meLink.talentId;
    return {
      ...w,
      me: meLink,
      meetingNotes: [],
      milestones: [],
      engagements: w.engagements.map((e) => ({ ...e, price: null, cost: null })),
      talents: w.talents.map((t) => (t.id === mine ? t : { ...t, email: null, utilOverride: null, flag: null })),
      trajectory: w.trajectory.filter((x) => mine && x.talentId === mine),
    };
  }));
  // Cheap change check the web app polls to pick up teammates' edits.
  r.get('/version', viewer, route(() => readVersion(db)));

  // ---- audit trail & undo ----
  r.get('/audit', requireRole('editor'), route(async (req) => ({
    entries: await listAudit(db, { q: String(req.query.q ?? ''), user: String(req.query.user ?? ''), limit: Number(req.query.limit ?? 300) }),
    people: await auditPeople(db),
    lastUndoable: req.user ? await lastUndoable(db, req.user.id) : null,
  })));
  r.post('/audit/:id/undo', requireRole('editor'), route(async (req) => {
    await undo(db, me(req), Number(req.params.id));
    return { ok: true };
  }));
  r.post('/audit/undo-last', requireRole('editor'), route(async (req) => {
    const id = await lastUndoable(db, me(req).id);
    if (!id) throw new HttpError(409, 'Nothing of yours to undo.');
    await undo(db, me(req), id);
    return { ok: true, undid: id };
  }));

  // ---- CSV exports (computed with the same engine as the UI) ----
  r.get('/export/:kind.csv', requireRole('editor'), route(async (req, res) => {
    const m = buildModel(await readWorkspace(db));
    let csv: string;
    switch (req.params.kind) {
      case 'engagements':
        csv = toCsv(m.engagements.map((e) => ({
          name: e.name, client: e.client, sector: e.sector, scope: e.scope, status: m.bucket(e), stage: stageLabel(e.stage),
          lead: m.name(e.leadId), team: e.teamIds.map((id) => m.name(id)).join('; '), supervisor: e.supervisorId ? m.name(e.supervisorId) : '',
          start: e.start, end: e.end, health: m.bucket(e) === 'active' ? m.health(e) : '', priority: m.bucket(e) === 'active' ? m.priority(e) : '',
          workload: e.workloadTier, price: e.price ?? '', cost: e.cost ?? '',
        })), ['name', 'client', 'sector', 'scope', 'status', 'stage', 'lead', 'team', 'supervisor', 'start', 'end', 'health', 'priority', 'workload', 'price', 'cost']);
        break;
      case 'talents':
        csv = toCsv(m.talents.map((t) => ({ name: t.name, title: t.title, department: t.department, utilization: t.util, status: t.utilStatus, engagements: t.engagementCount, capacity: t.projectCapacity, flagged: t.flag ? 'yes' : '' })),
          ['name', 'title', 'department', 'utilization', 'status', 'engagements', 'capacity', 'flagged']);
        break;
      case 'clients':
        csv = toCsv(m.clients(), ['name', 'industry', 'country', 'active', 'historical', 'owner']);
        break;
      case 'meeting-notes': {
        const w = await readWorkspace(db);
        const notes = [...(w.meetingNotes ?? [])].sort((a, b) => b.date.localeCompare(a.date) || a.engagementId.localeCompare(b.engagementId));
        const status = { 'on-track': 'On track', 'at-risk': 'At risk', 'off-track': 'Off track' } as const;
        csv = toCsv(notes.map((n) => {
          const e = m.engagement(n.engagementId);
          return {
            date: n.date, engagement: e?.name ?? '', client: e?.client ?? '', leader: e ? m.name(e.leadId) : '', status: status[n.rag],
            notes: [n.notes, n.whereWeAre && `Where we are: ${n.whereWeAre}`, n.challenges && `Challenges: ${n.challenges}`, n.nextSteps && `Next steps: ${n.nextSteps}`].filter(Boolean).join('\n'),
            comments: n.comments.map((c) => `${c.by}: ${c.text}`).join(' | '), written_by: n.createdBy, edited_by: n.editedBy ?? '',
          };
        }), ['date', 'engagement', 'client', 'leader', 'status', 'notes', 'comments', 'written_by', 'edited_by']);
        break;
      }
      case 'trajectory':
        csv = toCsv(m.data.trajectory, ['year', 'month', 'engagement', 'client', 'sector', 'scope', 'status', 'talent', 'title', 'role']);
        break;
      default:
        throw new HttpError(404, 'Unknown export.');
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="eeos-${req.params.kind}-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send('﻿' + csv);
    return undefined;
  }));

  // ---- full backup / restore (admins) ----
  r.get('/admin/backup', requireRole('admin'), route(async (_req, res) => {
    const w = await readWorkspace(db);
    const seed: SeedFile = {
      generatedAt: new Date().toISOString(), description: 'EEOS backup',
      talents: w.talents, engagements: w.engagements, clients: w.clients, capacityRules: w.capacityRules,
      trajectory: w.trajectory.map(({ id: _id, ...rest }) => rest), // eslint-disable-line @typescript-eslint/no-unused-vars
      meetingNotes: w.meetingNotes ?? [], milestones: w.milestones ?? [],
    };
    res.setHeader('Content-Disposition', `attachment; filename="eeos-backup-${seed.generatedAt.slice(0, 10)}.json"`);
    return seed;
  }));

  const seedSchema = z.object({
    talents: z.array(z.any()), engagements: z.array(z.any()), clients: z.array(z.any()), capacityRules: z.array(z.any()), trajectory: z.array(z.any()),
  }).passthrough();
  r.post('/admin/restore', requireRole('admin'), route(async (req) => {
    const seed = parse(seedSchema, req.body) as unknown as SeedFile;
    seed.description ??= `Restored backup (by ${me(req).name})`;
    await loadSeed(db, seed);
    return { ok: true };
  }));
  r.post('/admin/reset-demo', requireRole('admin'), route(async (req) => {
    const seed: SeedFile = JSON.parse(fs.readFileSync(opts.demoSeedPath, 'utf8'));
    seed.description += ` (reset by ${me(req).name})`;
    await loadSeed(db, seed);
    return { ok: true };
  }));

  return r;
}
