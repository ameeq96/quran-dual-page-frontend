import { randomBytes, createHash } from 'node:crypto';
import { Router, type Request, type Response } from 'express';

type PageState = { edition: string; page: number; pageCount: number; digest: string };
type Guest = { seen: number };
type Room = { host: string; invite: string; expires: number; seen: number; revision: number;
  state: PageState; guests: Map<string, Guest> };
const editions = new Set(['10_lines', '13_lines', '14_lines', '15_lines', '16_lines', '17_lines', 'kanzul_iman']);
const secret = () => randomBytes(24).toString('base64url');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function pageState(value: unknown): PageState {
  const v = value as PageState;
  if (!v || typeof v !== 'object' || Object.keys(v).some(k => !['edition','page','pageCount','digest'].includes(k)) ||
      !editions.has(v.edition) || !Number.isInteger(v.page) || !Number.isInteger(v.pageCount) ||
      v.page < 1 || v.pageCount < v.page || v.pageCount > 10000 ||
      typeof v.digest !== 'string' || !/^[a-f0-9]{64}$/.test(v.digest)) throw new Error('Invalid scan page.');
  return { edition: v.edition, page: v.page, pageCount: v.pageCount, digest: v.digest };
}
export function createReadingSessionsRouter(options: { now?: () => number; lifetimeMs?: number; maxRooms?: number } = {}) {
  const router = Router();
  const now = options.now ?? Date.now;
  const lifetime = options.lifetimeMs ?? 30 * 60_000;
  const rooms = new Map<string, Room>();
  const attempts = new Map<string, { start: number; count: number }>();
  const sweep = () => {
    for (const [id, room] of rooms) {
      if (room.expires <= now()) rooms.delete(id);
    }
    for (const [key, entry] of attempts) if (entry.start + 60_000 < now()) attempts.delete(key);
  };
  router.use((_req, res, next) => { sweep(); res.setHeader('Cache-Control', 'no-store'); next(); });
  function limited(req: Request, res: Response): boolean {
    // socket peer cannot be spoofed through a caller-supplied forwarded header.
    const key = req.socket.remoteAddress ?? 'unknown';
    let entry = attempts.get(key);
    if (!entry) { if (attempts.size >= 2048) { res.status(429).json({ error: 'Please try later.' }); return true; }
      entry = { start: now(), count: 0 }; attempts.set(key, entry); }
    if (++entry.count > 30) { res.status(429).json({ error: 'Please try later.' }); return true; }
    return false;
  }
  const view = (room: Room) => ({ state: room.state, revision: room.revision, expires: room.expires,
    hostPresent: room.seen + 30_000 >= now(), guests: room.guests.size });
  function authorize(req: Request, res: Response, hostOnly = false): Room | undefined {
    const room = rooms.get(String(req.params.id));
    const raw = req.headers.authorization;
    const token = typeof raw === 'string' && /^Bearer [A-Za-z0-9_-]{32}$/.test(raw) ? hash(raw.slice(7)) : '';
    if (!room || (token !== room.host && (hostOnly || !room.guests.has(token)))) {
      res.status(404).json({ error: 'Session unavailable or expired.' }); return;
    }
    if (token === room.host) room.seen = now(); else room.guests.get(token)!.seen = now();
    return room;
  }
  router.post('/', (req, res) => {
    if (limited(req, res)) return;
    try {
      const state = pageState(req.body?.state);
      if (rooms.size >= (options.maxRooms ?? 64)) { res.status(503).json({ error: 'Sessions are busy. Try later.' }); return; }
      const id = secret(), hostToken = secret(), inviteToken = secret();
      const room: Room = { host: hash(hostToken), invite: hash(inviteToken), expires: now() + lifetime,
        seen: now(), revision: 1, state, guests: new Map() };
      rooms.set(id, room);
      res.status(201).json({ roomId: id, hostToken, inviteToken, ...view(room) });
    } catch { res.status(400).json({ error: 'Invalid scan page.' }); }
  });
  router.post('/:id/join', (req, res) => {
    if (limited(req, res)) return;
    const room = rooms.get(String(req.params.id));
    const invite = req.body?.inviteToken;
    if (!room || typeof invite !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(invite) || hash(invite) !== room.invite) {
      res.status(404).json({ error: 'Invitation unavailable or expired.' }); return;
    }
    if (room.guests.size >= 8) { res.status(409).json({ error: 'This session is full.' }); return; }
    const guestToken = secret(); room.guests.set(hash(guestToken), { seen: now() });
    res.status(201).json({ guestToken, ...view(room) });
  });
  router.get('/:id', (req, res) => { const room = authorize(req, res); if (room) res.json(view(room)); });
  router.post('/:id/state', (req, res) => {
    const room = authorize(req, res, true); if (!room) return;
    try { const state = pageState(req.body?.state);
      if (JSON.stringify(state) !== JSON.stringify(room.state)) { room.state = state; room.revision++; }
      res.json(view(room));
    } catch { res.status(400).json({ error: 'Invalid scan page.' }); }
  });
  router.post('/:id/leave', (req, res) => {
    const room = authorize(req, res); if (!room) return;
    const token = hash(req.headers.authorization!.slice(7));
    if (token === room.host) { res.status(403).json({ error: 'Hosts must close the session.' }); return; }
    room.guests.delete(token); res.sendStatus(204);
  });
  router.post('/:id/close', (req, res) => { if (authorize(req, res, true)) { rooms.delete(String(req.params.id)); res.sendStatus(204); } });
  return router;
}
