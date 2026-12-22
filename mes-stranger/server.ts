import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

const DATA_DIR = path.resolve(__dirname, 'data');
const FEEDBACK_FILE = path.resolve(DATA_DIR, 'feedback.json');
const ADMIN_AUTH_FILE = path.resolve(DATA_DIR, 'admin-auth.json');
const QUESTIONS_FILE = path.resolve(DATA_DIR, 'questions.json');

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 6;
const FEEDBACK_WINDOW_MS = 60 * 1000;
const FEEDBACK_MAX_PER_WINDOW = 6;
const QUESTION_COMMENT_WINDOW_MS = 60 * 1000;
const QUESTION_COMMENT_MAX_PER_WINDOW = 12;
const QUESTION_REACT_WINDOW_MS = 60 * 1000;
const QUESTION_REACT_MAX_PER_WINDOW = 60;
const MAX_SSE_CLIENTS = 200;

const ALLOWED_CATEGORIES = new Set(['liked', 'bug', 'suggestion', 'thoughts']);
const ALLOWED_COMMUNITIES = new Set(['worldwide', 'bangladesh']);
const ALLOWED_STATUSES = new Set(['new', 'reviewed']);
const QUESTION_REACTION_EMOJIS = ['👍', '❤️', '😂', '😮', '😢'] as const;
const ALLOWED_QUESTION_REACTIONS = new Set<string>(QUESTION_REACTION_EMOJIS);
const SAFE_VOTER_ID_RE = /^[a-zA-Z0-9_-]{8,80}$/;

interface StoredAdminCredential {
  username: string;
  salt: string;
  passwordHash: string;
  createdAt: string;
}

interface StoredFeedbackEntry {
  id: string;
  senderId: string;
  authorAlias: string;
  community: 'worldwide' | 'bangladesh';
  category: 'liked' | 'bug' | 'suggestion' | 'thoughts';
  rating?: number;
  message: string;
  status: 'new' | 'reviewed';
  createdAt: string;
}

interface AdminSession {
  username: string;
  expiresAt: number;
}

interface RateBucket {
  count: number;
  resetAt: number;
}

interface StoredQuestionComment {
  id: string;
  name: string;
  classYear: string;
  group: string;
  text: string;
  reactions: Record<string, string>;
  createdAt: string;
}

interface StoredQuestion {
  id: string;
  text: string;
  reactions: Record<string, string>;
  comments: StoredQuestionComment[];
  createdAt: string;
  updatedAt: string;
}

const sessions = new Map<string, AdminSession>();
const loginAttempts = new Map<string, RateBucket>();
const feedbackRates = new Map<string, RateBucket>();
const questionCommentRates = new Map<string, RateBucket>();
const questionReactRates = new Map<string, RateBucket>();
const questionSseClients = new Set<Response>();

function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  ensureDataDir();
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(DATA_DIR + path.sep)) {
    throw new Error('Invalid storage path');
  }
  const tmpPath = `${resolved}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, resolved);
}

function readFeedbackStore(): StoredFeedbackEntry[] {
  try {
    if (!fs.existsSync(FEEDBACK_FILE)) return [];
    const raw = fs.readFileSync(FEEDBACK_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as StoredFeedbackEntry[]) : [];
  } catch {
    return [];
  }
}

function readQuestionsStore(): StoredQuestion[] {
  try {
    if (!fs.existsSync(QUESTIONS_FILE)) return [];
    const raw = fs.readFileSync(QUESTIONS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (q): q is StoredQuestion =>
          Boolean(q) &&
          typeof q.id === 'string' &&
          typeof q.text === 'string' &&
          Array.isArray(q.comments),
      )
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  } catch {
    return [];
  }
}

function summarizeReactions(
  reactions: Record<string, string> | undefined,
  voterId: string | null,
): {
  reactionCounts: Record<string, number>;
  totalReactions: number;
  myReaction: string | null;
} {
  const counts: Record<string, number> = {};
  for (const emoji of QUESTION_REACTION_EMOJIS) {
    counts[emoji] = 0;
  }
  let total = 0;
  let myReaction: string | null = null;

  if (reactions && typeof reactions === 'object') {
    for (const [key, emoji] of Object.entries(reactions)) {
      if (typeof emoji === 'string' && ALLOWED_QUESTION_REACTIONS.has(emoji)) {
        counts[emoji] = (counts[emoji] ?? 0) + 1;
        total += 1;
        if (voterId && key === voterId) {
          myReaction = emoji;
        }
      }
    }
  }

  return { reactionCounts: counts, totalReactions: total, myReaction };
}

function toPublicQuestion(q: StoredQuestion, voterId: string | null) {
  const qStats = summarizeReactions(q.reactions, voterId);
  const comments = q.comments
    .map((c) => {
      const cStats = summarizeReactions(c.reactions, voterId);
      return {
        id: c.id,
        name: c.name,
        classYear: c.classYear,
        group: c.group,
        text: c.text,
        createdAt: c.createdAt,
        ...cStats,
      };
    })
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  return {
    id: q.id,
    text: q.text,
    createdAt: q.createdAt,
    updatedAt: q.updatedAt,
    commentCount: comments.length,
    ...qStats,
    comments,
  };
}

function broadcastQuestionsUpdated(): void {
  const payload = `data: ${JSON.stringify({ type: 'questions_updated', at: Date.now() })}\n\n`;
  for (const client of questionSseClients) {
    try {
      client.write(payload);
    } catch {
      questionSseClients.delete(client);
    }
  }
}

function toggleReactionOnMap(
  reactions: Record<string, string> | undefined,
  voterId: string,
  emoji: string,
): Record<string, string> {
  const next: Record<string, string> = reactions && typeof reactions === 'object' ? { ...reactions } : {};
  if (next[voterId] === emoji) {
    delete next[voterId];
  } else {
    next[voterId] = emoji;
  }
  return next;
}

function readSavedAdminCred(): StoredAdminCredential | null {
  try {
    if (!fs.existsSync(ADMIN_AUTH_FILE)) return null;
    const raw = fs.readFileSync(ADMIN_AUTH_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<StoredAdminCredential>;
    if (
      typeof parsed.username === 'string' &&
      parsed.username.trim().length > 0 &&
      typeof parsed.salt === 'string' &&
      typeof parsed.passwordHash === 'string'
    ) {
      return {
        username: parsed.username,
        salt: parsed.salt,
        passwordHash: parsed.passwordHash,
        createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
      };
    }
    return null;
  } catch {
    return null;
  }
}

function getEnvAdminCred(): { username: string; password: string } | null {
  const username = (process.env.ADMIN_USERNAME ?? '').trim();
  const password = process.env.ADMIN_PASSWORD ?? '';
  if (username.length > 0 && password.length > 0) {
    return { username, password };
  }
  return null;
}

function hashPassword(password: string, saltHex: string): Buffer {
  return crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64);
}

function safeEqualText(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyPasswordHash(password: string, saltHex: string, expectedHex: string): boolean {
  const derived = hashPassword(password, saltHex);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function sanitizeText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

function getClientKey(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim().length > 0) {
    return forwarded.split(',')[0].trim().slice(0, 64);
  }
  return (req.ip || req.socket.remoteAddress || 'unknown').slice(0, 64);
}

function checkRateLimit(
  buckets: Map<string, RateBucket>,
  key: string,
  max: number,
  windowMs: number,
): boolean {
  const now = Date.now();
  const current = buckets.get(key);
  if (!current || now >= current.resetAt) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (current.count >= max) {
    return false;
  }
  current.count += 1;
  return true;
}

function pruneExpiredSessions(): void {
  const now = Date.now();
  for (const [token, session] of sessions.entries()) {
    if (session.expiresAt <= now) {
      sessions.delete(token);
    }
  }
}

function createAdminSession(username: string): { token: string; expiresAt: number } {
  pruneExpiredSessions();
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = Date.now() + SESSION_TTL_MS;
  sessions.set(token, { username, expiresAt });
  return { token, expiresAt };
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length).trim();
  return token.length >= 32 ? token : null;
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  pruneExpiredSessions();
  const token = extractBearerToken(req);
  if (!token) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const session = sessions.get(token);
  if (!session || session.expiresAt <= Date.now()) {
    if (token) sessions.delete(token);
    res.status(401).json({ error: 'Session expired. Please sign in again.' });
    return;
  }
  (req as Request & { adminUsername?: string; adminToken?: string }).adminUsername =
    session.username;
  (req as Request & { adminUsername?: string; adminToken?: string }).adminToken = token;
  next();
}

function generateId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
}

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '32kb' }));

  // Check whether admin credentials are configured (env overrides saved hash).
  app.get('/api/admin/status', (req: Request, res: Response) => {
    pruneExpiredSessions();
    const envCred = getEnvAdminCred();
    const savedCred = readSavedAdminCred();
    const configured = Boolean(envCred || savedCred);
    const token = extractBearerToken(req);
    const activeSession = token ? sessions.get(token) : undefined;
    const authenticated = Boolean(activeSession && activeSession.expiresAt > Date.now());

    res.json({
      configured,
      setupRequired: !configured,
      source: envCred ? 'env' : savedCred ? 'claimed' : 'none',
      authenticated,
      username: authenticated ? activeSession?.username : null,
    });
  });

  // One-time first-run setup when ADMIN_USERNAME / ADMIN_PASSWORD are not set yet.
  app.post('/api/admin/setup', (req: Request, res: Response) => {
    if (getEnvAdminCred() || readSavedAdminCred()) {
      res.status(409).json({ error: 'Admin account is already configured.' });
      return;
    }

    const username = sanitizeText(req.body?.username, 64);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (username.length < 3) {
      res.status(400).json({ error: 'Username must be at least 3 characters.' });
      return;
    }
    if (password.length < 8 || password.length > 128) {
      res.status(400).json({ error: 'Password must be between 8 and 128 characters.' });
      return;
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = hashPassword(password, salt).toString('hex');
    const record: StoredAdminCredential = {
      username,
      salt,
      passwordHash,
      createdAt: new Date().toISOString(),
    };

    try {
      // Atomic exclusive create prevents race conditions.
      ensureDataDir();
      fs.writeFileSync(ADMIN_AUTH_FILE, JSON.stringify(record, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
    } catch {
      res.status(409).json({ error: 'Admin account is already configured.' });
      return;
    }

    const session = createAdminSession(username);
    res.status(201).json({
      token: session.token,
      username,
      expiresAt: session.expiresAt,
    });
  });

  // Admin login verified strictly on the server.
  app.post('/api/admin/login', (req: Request, res: Response) => {
    const clientKey = getClientKey(req);
    if (!checkRateLimit(loginAttempts, clientKey, LOGIN_MAX_ATTEMPTS, LOGIN_WINDOW_MS)) {
      res.status(429).json({ error: 'Too many login attempts. Please wait a few minutes.' });
      return;
    }

    const username = sanitizeText(req.body?.username, 64);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!username || !password) {
      res.status(400).json({ error: 'Please enter both username and password.' });
      return;
    }

    const envCred = getEnvAdminCred();
    if (envCred) {
      const userMatch = safeEqualText(username, envCred.username);
      const passMatch = safeEqualText(password, envCred.password);
      if (!userMatch || !passMatch) {
        res.status(401).json({ error: 'Invalid username or password.' });
        return;
      }
      loginAttempts.delete(clientKey);
      const session = createAdminSession(envCred.username);
      res.json({ token: session.token, username: envCred.username, expiresAt: session.expiresAt });
      return;
    }

    const savedCred = readSavedAdminCred();
    if (!savedCred) {
      res.status(409).json({ error: 'Admin account has not been set up yet.' });
      return;
    }

    const userMatch = safeEqualText(username, savedCred.username);
    const passMatch = verifyPasswordHash(password, savedCred.salt, savedCred.passwordHash);
    if (!userMatch || !passMatch) {
      res.status(401).json({ error: 'Invalid username or password.' });
      return;
    }

    loginAttempts.delete(clientKey);
    const session = createAdminSession(savedCred.username);
    res.json({ token: session.token, username: savedCred.username, expiresAt: session.expiresAt });
  });

  app.post('/api/admin/logout', requireAdmin, (req: Request, res: Response) => {
    const token = (req as Request & { adminToken?: string }).adminToken;
    if (token) sessions.delete(token);
    res.json({ ok: true });
  });

  // Public aggregate rating summary (zero PII: never exposes comments or names).
  app.get('/api/rating-summary', (_req: Request, res: Response) => {
    const items = readFeedbackStore();
    let totalRatings = 0;
    let sum = 0;
    for (const item of items) {
      if (typeof item.rating === 'number' && Number.isFinite(item.rating)) {
        const r = Math.round(item.rating);
        if (r >= 1 && r <= 5) {
          totalRatings += 1;
          sum += r;
        }
      }
    }
    const averageStars = totalRatings > 0 ? Number((sum / totalRatings).toFixed(1)) : null;
    const ratingPercent = totalRatings > 0 ? Math.round((sum / (totalRatings * 5)) * 100) : null;
    res.json({ totalRatings, averageStars, ratingPercent });
  });

  // Public feedback submission (write-only; never exposes existing comments).
  app.post('/api/feedback', (req: Request, res: Response) => {
    const clientKey = getClientKey(req);
    if (!checkRateLimit(feedbackRates, clientKey, FEEDBACK_MAX_PER_WINDOW, FEEDBACK_WINDOW_MS)) {
      res.status(429).json({ error: 'Too many submissions. Please wait a minute and try again.' });
      return;
    }

    const senderId = sanitizeText(req.body?.senderId, 128) || 'anonymous';
    const authorAlias = sanitizeText(req.body?.authorAlias, 40) || 'Anonymous';
    const communityRaw = sanitizeText(req.body?.community, 20);
    const categoryRaw = sanitizeText(req.body?.category, 20);
    const message = sanitizeText(req.body?.message, 1000);
    const ratingRaw = req.body?.rating;

    if (message.length < 3) {
      res.status(400).json({ error: 'Please write at least 3 characters before sending.' });
      return;
    }
    if (!ALLOWED_CATEGORIES.has(categoryRaw)) {
      res.status(400).json({ error: 'Please choose a valid feedback topic.' });
      return;
    }
    const community = ALLOWED_COMMUNITIES.has(communityRaw)
      ? (communityRaw as 'worldwide' | 'bangladesh')
      : 'worldwide';

    let rating: number | undefined;
    if (typeof ratingRaw === 'number' && Number.isFinite(ratingRaw)) {
      const rounded = Math.round(ratingRaw);
      if (rounded >= 1 && rounded <= 5) rating = rounded;
    }

    const entry: StoredFeedbackEntry = {
      id: generateId('fb'),
      senderId,
      authorAlias,
      community,
      category: categoryRaw as StoredFeedbackEntry['category'],
      ...(rating !== undefined ? { rating } : {}),
      message,
      status: 'new',
      createdAt: new Date().toISOString(),
    };

    const current = readFeedbackStore();
    const updated = [entry, ...current].slice(0, 500);
    writeJsonAtomic(FEEDBACK_FILE, updated);

    res.status(201).json({ id: entry.id });
  });

  // Admin-only feedback read/update/delete routes.
  app.get('/api/admin/feedback', requireAdmin, (_req: Request, res: Response) => {
    const items = readFeedbackStore();
    res.json({ items });
  });

  app.patch('/api/admin/feedback/:id', requireAdmin, (req: Request, res: Response) => {
    const id = sanitizeText(req.params.id, 128);
    const statusRaw = sanitizeText(req.body?.status, 20);
    if (!id || !ALLOWED_STATUSES.has(statusRaw)) {
      res.status(400).json({ error: 'Invalid feedback update request.' });
      return;
    }

    const items = readFeedbackStore();
    const idx = items.findIndex((row) => row.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'Comment not found.' });
      return;
    }

    items[idx] = {
      ...items[idx],
      status: statusRaw as 'new' | 'reviewed',
    };
    writeJsonAtomic(FEEDBACK_FILE, items);
    res.json({ item: items[idx] });
  });

  app.delete('/api/admin/feedback/:id', requireAdmin, (req: Request, res: Response) => {
    const id = sanitizeText(req.params.id, 128);
    if (!id) {
      res.status(400).json({ error: 'Invalid comment ID.' });
      return;
    }

    const items = readFeedbackStore();
    const filtered = items.filter((row) => row.id !== id);
    if (filtered.length === items.length) {
      res.status(404).json({ error: 'Comment not found.' });
      return;
    }

    writeJsonAtomic(FEEDBACK_FILE, filtered);
    res.json({ ok: true });
  });

  // --- Aj er Proshno (Question of the Day) ---
  app.get('/api/questions/stream', (req: Request, res: Response) => {
    if (questionSseClients.size >= MAX_SSE_CLIENTS) {
      res.status(503).json({ error: 'Live stream busy. Please retry shortly.' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    res.write(`data: ${JSON.stringify({ type: 'connected', at: Date.now() })}\n\n`);

    questionSseClients.add(res);
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
        questionSseClients.delete(res);
      }
    }, 25000);

    req.on('close', () => {
      clearInterval(heartbeat);
      questionSseClients.delete(res);
    });
  });

  app.get('/api/questions', (req: Request, res: Response) => {
    const rawVoter = typeof req.query.voterId === 'string' ? req.query.voterId.trim() : '';
    const voterId = SAFE_VOTER_ID_RE.test(rawVoter) ? rawVoter : null;
    const items = readQuestionsStore().map((q) => toPublicQuestion(q, voterId));
    res.json({ items });
  });

  app.post('/api/questions/:id/comments', (req: Request, res: Response) => {
    const clientKey = getClientKey(req);
    if (
      !checkRateLimit(
        questionCommentRates,
        clientKey,
        QUESTION_COMMENT_MAX_PER_WINDOW,
        QUESTION_COMMENT_WINDOW_MS,
      )
    ) {
      res.status(429).json({ error: 'Too many comments. Please wait a moment and try again.' });
      return;
    }

    const questionId = sanitizeText(req.params.id, 128);
    const name = sanitizeText(req.body?.name, 50);
    const classYear = sanitizeText(req.body?.classYear, 40);
    const group = sanitizeText(req.body?.group, 40);
    const text = sanitizeText(req.body?.text, 300);

    if (!name) {
      res.status(400).json({ error: 'Please enter your name.' });
      return;
    }
    if (!classYear) {
      res.status(400).json({ error: 'Please enter your class or year.' });
      return;
    }
    if (!group) {
      res.status(400).json({ error: 'Please enter your group.' });
      return;
    }
    if (text.length < 1) {
      res.status(400).json({ error: 'Please write your answer before posting.' });
      return;
    }

    const questions = readQuestionsStore();
    const idx = questions.findIndex((q) => q.id === questionId);
    if (idx === -1) {
      res.status(404).json({ error: 'Question not found.' });
      return;
    }

    const comment: StoredQuestionComment = {
      id: generateId('qc'),
      name,
      classYear,
      group,
      text,
      reactions: {},
      createdAt: new Date().toISOString(),
    };

    const existingComments = Array.isArray(questions[idx].comments) ? questions[idx].comments : [];
    questions[idx] = {
      ...questions[idx],
      comments: [comment, ...existingComments].slice(0, 500),
    };

    writeJsonAtomic(QUESTIONS_FILE, questions);
    broadcastQuestionsUpdated();

    res.status(201).json({ item: toPublicQuestion(questions[idx], null) });
  });

  app.post('/api/questions/:id/react', (req: Request, res: Response) => {
    const clientKey = getClientKey(req);
    if (
      !checkRateLimit(
        questionReactRates,
        clientKey,
        QUESTION_REACT_MAX_PER_WINDOW,
        QUESTION_REACT_WINDOW_MS,
      )
    ) {
      res.status(429).json({ error: 'Slow down a bit before reacting again.' });
      return;
    }

    const questionId = sanitizeText(req.params.id, 128);
    const voterId = typeof req.body?.voterId === 'string' ? req.body.voterId.trim() : '';
    const emoji = typeof req.body?.emoji === 'string' ? req.body.emoji.trim() : '';

    if (!SAFE_VOTER_ID_RE.test(voterId) || !ALLOWED_QUESTION_REACTIONS.has(emoji)) {
      res.status(400).json({ error: 'Invalid reaction request.' });
      return;
    }

    const questions = readQuestionsStore();
    const idx = questions.findIndex((q) => q.id === questionId);
    if (idx === -1) {
      res.status(404).json({ error: 'Question not found.' });
      return;
    }

    questions[idx] = {
      ...questions[idx],
      reactions: toggleReactionOnMap(questions[idx].reactions, voterId, emoji),
    };

    writeJsonAtomic(QUESTIONS_FILE, questions);
    broadcastQuestionsUpdated();

    res.json({ item: toPublicQuestion(questions[idx], voterId) });
  });

  app.post('/api/questions/:id/comments/:commentId/react', (req: Request, res: Response) => {
    const clientKey = getClientKey(req);
    if (
      !checkRateLimit(
        questionReactRates,
        clientKey,
        QUESTION_REACT_MAX_PER_WINDOW,
        QUESTION_REACT_WINDOW_MS,
      )
    ) {
      res.status(429).json({ error: 'Slow down a bit before reacting again.' });
      return;
    }

    const questionId = sanitizeText(req.params.id, 128);
    const commentId = sanitizeText(req.params.commentId, 128);
    const voterId = typeof req.body?.voterId === 'string' ? req.body.voterId.trim() : '';
    const emoji = typeof req.body?.emoji === 'string' ? req.body.emoji.trim() : '';

    if (!SAFE_VOTER_ID_RE.test(voterId) || !ALLOWED_QUESTION_REACTIONS.has(emoji)) {
      res.status(400).json({ error: 'Invalid reaction request.' });
      return;
    }

    const questions = readQuestionsStore();
    const qIdx = questions.findIndex((q) => q.id === questionId);
    if (qIdx === -1) {
      res.status(404).json({ error: 'Question not found.' });
      return;
    }

    const cIdx = questions[qIdx].comments.findIndex((c) => c.id === commentId);
    if (cIdx === -1) {
      res.status(404).json({ error: 'Comment not found.' });
      return;
    }

    const nextComments = [...questions[qIdx].comments];
    nextComments[cIdx] = {
      ...nextComments[cIdx],
      reactions: toggleReactionOnMap(nextComments[cIdx].reactions, voterId, emoji),
    };
    questions[qIdx] = {
      ...questions[qIdx],
      comments: nextComments,
    };

    writeJsonAtomic(QUESTIONS_FILE, questions);
    broadcastQuestionsUpdated();

    res.json({ item: toPublicQuestion(questions[qIdx], voterId) });
  });

  // Admin-only Aj er Proshno routes (strict backend auth enforcement).
  app.post('/api/admin/questions', requireAdmin, (req: Request, res: Response) => {
    const text = sanitizeText(req.body?.text, 400);
    if (text.length < 3) {
      res.status(400).json({ error: 'Question must be at least 3 characters long.' });
      return;
    }

    const now = new Date().toISOString();
    const record: StoredQuestion = {
      id: generateId('qn'),
      text,
      reactions: {},
      comments: [],
      createdAt: now,
      updatedAt: now,
    };

    const questions = readQuestionsStore();
    const updated = [record, ...questions].slice(0, 200);
    writeJsonAtomic(QUESTIONS_FILE, updated);
    broadcastQuestionsUpdated();

    res.status(201).json({ item: toPublicQuestion(record, null) });
  });

  app.patch('/api/admin/questions/:id', requireAdmin, (req: Request, res: Response) => {
    const id = sanitizeText(req.params.id, 128);
    const text = sanitizeText(req.body?.text, 400);
    if (!id || text.length < 3) {
      res.status(400).json({ error: 'Question must be at least 3 characters long.' });
      return;
    }

    const questions = readQuestionsStore();
    const idx = questions.findIndex((q) => q.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'Question not found.' });
      return;
    }

    questions[idx] = {
      ...questions[idx],
      text,
      updatedAt: new Date().toISOString(),
    };

    writeJsonAtomic(QUESTIONS_FILE, questions);
    broadcastQuestionsUpdated();

    res.json({ item: toPublicQuestion(questions[idx], null) });
  });

  app.delete('/api/admin/questions/:id', requireAdmin, (req: Request, res: Response) => {
    const id = sanitizeText(req.params.id, 128);
    if (!id) {
      res.status(400).json({ error: 'Invalid question ID.' });
      return;
    }

    const questions = readQuestionsStore();
    const filtered = questions.filter((q) => q.id !== id);
    if (filtered.length === questions.length) {
      res.status(404).json({ error: 'Question not found.' });
      return;
    }

    writeJsonAtomic(QUESTIONS_FILE, filtered);
    broadcastQuestionsUpdated();

    res.json({ ok: true });
  });

  app.delete(
    '/api/admin/questions/:id/comments/:commentId',
    requireAdmin,
    (req: Request, res: Response) => {
      const questionId = sanitizeText(req.params.id, 128);
      const commentId = sanitizeText(req.params.commentId, 128);
      if (!questionId || !commentId) {
        res.status(400).json({ error: 'Invalid ID.' });
        return;
      }

      const questions = readQuestionsStore();
      const idx = questions.findIndex((q) => q.id === questionId);
      if (idx === -1) {
        res.status(404).json({ error: 'Question not found.' });
        return;
      }

      const nextComments = questions[idx].comments.filter((c) => c.id !== commentId);
      if (nextComments.length === questions[idx].comments.length) {
        res.status(404).json({ error: 'Comment not found.' });
        return;
      }

      questions[idx] = {
        ...questions[idx],
        comments: nextComments,
      };

      writeJsonAtomic(QUESTIONS_FILE, questions);
      broadcastQuestionsUpdated();

      res.json({ item: toPublicQuestion(questions[idx], null) });
    },
  );

  // Reject unknown API endpoints cleanly instead of falling back to index.html.
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.use((_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`MES Stranger server listening on http://localhost:${PORT}`);
  });
}

void startServer();
