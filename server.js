const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const Database = require('better-sqlite3');
const bcrypt = require('bcrypt');
const { v4: uuidv4 } = require('uuid');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.json());

// ─── Database ─────────────────────────────────────────────────────────────────

const db = new Database('chapters.db');

db.exec(`
  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS auth_tokens (
    token TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    created_at INTEGER DEFAULT (strftime('%s','now')),
    FOREIGN KEY (account_id) REFERENCES accounts(id)
  );

  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    account_a TEXT,
    account_b TEXT,
    chapter_a INTEGER,
    chapter_b INTEGER,
    started_at INTEGER DEFAULT (strftime('%s','now')),
    ended_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT,
    sender_account TEXT,
    content TEXT,
    sent_at INTEGER DEFAULT (strftime('%s','now'))
  );
`);

// ─── Auth Helpers ─────────────────────────────────────────────────────────────

function getAccountByToken(token) {
  const row = db.prepare(`
    SELECT a.* FROM accounts a
    JOIN auth_tokens t ON t.account_id = a.id
    WHERE t.token = ?
  `).get(token);
  return row || null;
}

function getChapterNumber(accountId) {
  const r = db.prepare(`
    SELECT COUNT(*) as c FROM conversations
    WHERE account_a = ? OR account_b = ?
  `).get(accountId, accountId);
  return (r?.c || 0) + 1;
}

function createConversation(accA, accB) {
  const id = uuidv4();
  const cA = getChapterNumber(accA);
  const cB = getChapterNumber(accB);
  db.prepare(`
    INSERT INTO conversations (id, account_a, account_b, chapter_a, chapter_b)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, accA, accB, cA, cB);
  return { id, chapterA: cA, chapterB: cB };
}

function endConversation(id) {
  db.prepare(`UPDATE conversations SET ended_at = strftime('%s','now') WHERE id = ?`).run(id);
}

function saveMessage(convId, senderAcc, content) {
  db.prepare(`INSERT INTO messages (conversation_id, sender_account, content) VALUES (?, ?, ?)`)
    .run(convId, senderAcc, content);
}

function getHistory(accountId) {
  const convs = db.prepare(`
    SELECT *,
      CASE WHEN account_a = ? THEN chapter_a ELSE chapter_b END as my_chapter
    FROM conversations
    WHERE account_a = ? OR account_b = ?
    ORDER BY started_at DESC
  `).all(accountId, accountId, accountId);

  return convs.map(conv => {
    const msgs = db.prepare(`
      SELECT *,
        CASE WHEN sender_account = ? THEN 'you' ELSE 'stranger' END as sender
      FROM messages WHERE conversation_id = ? ORDER BY sent_at ASC
    `).all(accountId, conv.id);

    return {
      id: conv.id,
      chapter: conv.my_chapter,
      startedAt: conv.started_at * 1000,
      endedAt: conv.ended_at ? conv.ended_at * 1000 : null,
      messageCount: msgs.length,
      preview: msgs[0]?.content || '',
      messages: msgs.map(m => ({ sender: m.sender, content: m.content, sentAt: m.sent_at * 1000 }))
    };
  });
}

// ─── REST Auth Routes ─────────────────────────────────────────────────────────

app.post('/api/register', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'Username and password required.' });
  if (username.length < 3 || username.length > 20) return res.status(400).json({ error: 'Username must be 3-20 characters.' });
  if (!/^[a-zA-Z0-9_]+$/.test(username)) return res.status(400).json({ error: 'Only letters, numbers and underscores.' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });

  const existing = db.prepare('SELECT id FROM accounts WHERE username = ?').get(username);
  if (existing) return res.status(409).json({ error: 'Username already taken.' });

  const hash = await bcrypt.hash(password, 12);
  const id = uuidv4();
  db.prepare('INSERT INTO accounts (id, username, password_hash) VALUES (?, ?, ?)').run(id, username, hash);

  const token = uuidv4();
  db.prepare('INSERT INTO auth_tokens (token, account_id) VALUES (?, ?)').run(token, id);
  res.json({ token, username, id });
});

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'Username and password required.' });

  const account = db.prepare('SELECT * FROM accounts WHERE username = ?').get(username);
  if (!account) return res.status(401).json({ error: 'Invalid username or password.' });

  const match = await bcrypt.compare(password, account.password_hash);
  if (!match) return res.status(401).json({ error: 'Invalid username or password.' });

  const token = uuidv4();
  db.prepare('INSERT INTO auth_tokens (token, account_id) VALUES (?, ?)').run(token, account.id);
  res.json({ token, username: account.username, id: account.id });
});

app.get('/api/me', (req, res) => {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'No token.' });
  const account = getAccountByToken(token);
  if (!account) return res.status(401).json({ error: 'Invalid token.' });
  res.json({ username: account.username, id: account.id });
});

// ─── Socket.io ────────────────────────────────────────────────────────────────

const waitingQueue = [];
const activeChats = new Map();

io.on('connection', (socket) => {

  socket.on('auth', ({ token }) => {
    const account = getAccountByToken(token);
    if (!account) { socket.emit('auth_error'); return; }
    socket.accountId = account.id;
    socket.username = account.username;
    socket.emit('authed', { username: account.username });
    socket.emit('history', getHistory(account.id));
    io.emit('online_count', io.engine.clientsCount);
  });

  socket.on('find_stranger', () => {
    if (!socket.accountId) return;
    if (activeChats.has(socket.id)) return;
    const existing = waitingQueue.findIndex(q => q.socketId === socket.id);
    if (existing !== -1) waitingQueue.splice(existing, 1);

    const partner = waitingQueue.find(q => q.accountId !== socket.accountId);
    if (partner) {
      const idx = waitingQueue.indexOf(partner);
      waitingQueue.splice(idx, 1);
      const partnerSocket = io.sockets.sockets.get(partner.socketId);
      if (!partnerSocket?.connected) {
        waitingQueue.push({ socketId: socket.id, accountId: socket.accountId });
        socket.emit('waiting'); return;
      }
      const conv = createConversation(socket.accountId, partner.accountId);
      activeChats.set(socket.id, { partnerId: partner.socketId, convId: conv.id, chapter: conv.chapterA });
      activeChats.set(partner.socketId, { partnerId: socket.id, convId: conv.id, chapter: conv.chapterB });
      socket.emit('matched', { chapter: conv.chapterA });
      partnerSocket.emit('matched', { chapter: conv.chapterB });
    } else {
      waitingQueue.push({ socketId: socket.id, accountId: socket.accountId });
      socket.emit('waiting');
    }
  });

  socket.on('message', ({ content }) => {
    const chat = activeChats.get(socket.id);
    if (!chat || !content) return;
    const words = content.trim().split(/\s+/).filter(Boolean).length;
    if (words === 0 || words > 30) return;
    saveMessage(chat.convId, socket.accountId, content.trim());
    const p = io.sockets.sockets.get(chat.partnerId);
    if (p?.connected) p.emit('message', { content: content.trim() });
    socket.emit('message_sent', { content: content.trim() });
  });

  socket.on('typing', () => {
    const p = io.sockets.sockets.get(activeChats.get(socket.id)?.partnerId);
    if (p?.connected) p.emit('stranger_typing');
  });

  socket.on('stop_typing', () => {
    const p = io.sockets.sockets.get(activeChats.get(socket.id)?.partnerId);
    if (p?.connected) p.emit('stranger_stop_typing');
  });

  socket.on('leave_chat', () => handleLeave(socket));

  socket.on('cancel_search', () => {
    const i = waitingQueue.findIndex(q => q.socketId === socket.id);
    if (i !== -1) waitingQueue.splice(i, 1);
    socket.emit('search_cancelled');
  });

  socket.on('get_history', () => {
    if (socket.accountId) socket.emit('history', getHistory(socket.accountId));
  });

  socket.on('disconnect', () => {
    const i = waitingQueue.findIndex(q => q.socketId === socket.id);
    if (i !== -1) waitingQueue.splice(i, 1);
    handleLeave(socket);
    io.emit('online_count', io.engine.clientsCount);
  });

  function handleLeave(socket) {
    const chat = activeChats.get(socket.id);
    if (!chat) return;
    endConversation(chat.convId);
    const p = io.sockets.sockets.get(chat.partnerId);
    if (p?.connected) {
      p.emit('stranger_left');
      activeChats.delete(chat.partnerId);
      if (p.accountId) p.emit('history', getHistory(p.accountId));
    }
    activeChats.delete(socket.id);
    if (socket.accountId) socket.emit('history', getHistory(socket.accountId));
  }
});

// ─── Static ───────────────────────────────────────────────────────────────────

app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`\n  📖 Chapters → http://localhost:${PORT}\n`));
