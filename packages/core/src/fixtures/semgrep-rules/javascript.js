// Rule tests for packages/core/rules/semgrep/javascript.yml, run by `semgrep --test` (see
// ../../scanners/semgrep-rules.test.ts). A "ruleid" comment marks the next line as a required
// finding of that rule and an "ok" comment marks a near miss that must stay quiet. Deliberately
// vulnerable sample code: never run it. Secrets here are short, low-entropy placeholders.
'use strict';

const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const { exec, execSync, execFile, spawn } = require('node:child_process');
const axios = require('axios');
const jwt = require('jsonwebtoken');
const session = require('express-session');
const cookieParser = require('cookie-parser');
const cors = require('cors');
const libxmljs = require('libxmljs');
const _ = require('lodash');
const db = require('./db');
const User = require('./models/user');
const knex = require('./knex');

const app = express();

// ------------------------------------------------------------------------ SQL injection

app.get('/sql/users', (req, res) => {
  const sql = "SELECT * FROM users WHERE name = '" + req.query.name + "'";
  // ruleid: codewarden.javascript.sql-injection
  db.query(sql, (err, rows) => res.json(rows));
});

app.get('/sql/knex', async (req, res) => {
  // ruleid: codewarden.javascript.sql-injection
  const rows = await knex.raw(`SELECT * FROM orders WHERE id = ${req.params.id}`);
  res.json(rows);
});

app.get('/sql/prisma', async (req, res) => {
  // ruleid: codewarden.javascript.sql-injection
  const rows = await prisma.$queryRawUnsafe('SELECT * FROM t WHERE c = ' + req.query.c);
  res.json(rows);
});

app.get('/sql/safe', (req, res) => {
  // ok: codewarden.javascript.sql-injection
  db.query('SELECT * FROM users WHERE name = ?', [req.query.name], (err, rows) => res.json(rows));
});

app.get('/sql/not-a-request', (req, res) => {
  const cache = { query: 'SELECT 1' };
  // ok: codewarden.javascript.sql-injection
  db.query(cache.query, (err, rows) => res.json(rows));
});

function countAudit() {
  // ruleid: codewarden.javascript.sql-string-concatenation
  db.query('SELECT COUNT(*) FROM ' + AUDIT_TABLE, () => {});
  // ok: codewarden.javascript.sql-string-concatenation
  db.query('SELECT COUNT(*) FROM audit_log', () => {});
}

// ---------------------------------------------------------------------- NoSQL injection

app.get('/nosql/where', async (req, res) => {
  // ruleid: codewarden.javascript.nosql-where-injection
  const users = await User.find({ $where: 'this.name == "' + req.query.name + '"' });
  res.json(users);
});

app.get('/nosql/where-safe', async (req, res) => {
  // ok: codewarden.javascript.nosql-where-injection
  const users = await User.find({ $where: 'this.age > 18' });
  res.json(users);
});

app.post('/nosql/login', async (req, res) => {
  // ruleid: codewarden.javascript.nosql-operator-injection
  const user = await User.findOne({ username: req.body.username, password: req.body.password });
  res.json({ ok: Boolean(user) });
});

app.post('/nosql/login-safe', async (req, res) => {
  // ok: codewarden.javascript.nosql-operator-injection
  const user = await User.findOne({ username: String(req.body.username) });
  res.json({ ok: Boolean(user) });
});

app.get('/nosql/by-id', async (req, res) => {
  // ok: codewarden.javascript.nosql-operator-injection
  const user = await User.findOne({ _id: req.params.id });
  res.json(user);
});

app.get('/nosql/sequelize', async (req, res) => {
  // ok: codewarden.javascript.nosql-operator-injection
  const user = await User.findOne({ where: { name: req.query.name } });
  res.json(user);
});

// -------------------------------------------------------------------- command injection

app.get('/cmd/ping', (req, res) => {
  // ruleid: codewarden.javascript.command-injection
  exec('ping -c 1 ' + req.query.host, (err, stdout) => res.send(String(stdout.length)));
});

app.get('/cmd/convert', (req, res) => {
  // ruleid: codewarden.javascript.command-injection
  cp.execSync(`convert uploads/${req.body.file} out.png`);
  res.end();
});

app.get('/cmd/spawn-shell', (req, res) => {
  // ruleid: codewarden.javascript.command-injection
  spawn('ls ' + req.query.dir, { shell: true });
  res.end();
});

app.get('/cmd/spawn-safe', (req, res) => {
  // ok: codewarden.javascript.command-injection
  spawn('ls', [req.query.dir]);
  // ok: codewarden.javascript.command-injection
  execFile('ping', ['-c', '1', req.query.host]);
  res.end();
});

app.get('/cmd/regex-exec', (req, res) => {
  const pattern = /^(\d+)-(\d+)$/;
  // ok: codewarden.javascript.command-injection
  const match = pattern.exec(req.query.range);
  res.json(match);
});

// ------------------------------------------------------------- template and code injection

app.get('/template', (req, res) => {
  // ruleid: codewarden.javascript.template-injection
  const render = _.template(req.query.template);
  res.json({ out: render({}).length });
});

app.get('/template-safe', (req, res) => {
  // ok: codewarden.javascript.template-injection
  const render = _.template('Hello <%- name %>');
  res.json({ out: render({ name: req.query.name }).length });
});

app.post('/eval', (req, res) => {
  // ruleid: codewarden.javascript.code-injection
  const result = eval(req.body.expression);
  res.json({ result });
});

app.post('/function', (req, res) => {
  // ruleid: codewarden.javascript.code-injection
  const fn = new Function('x', req.body.code);
  res.json({ result: fn(1) });
});

app.post('/vm', (req, res) => {
  // ruleid: codewarden.javascript.code-injection
  const result = vm.runInNewContext(req.body.code, {});
  res.json({ result });
});

app.get('/timer', (req, res) => {
  // ruleid: codewarden.javascript.code-injection
  setTimeout('console.log(' + req.query.msg + ')', 10);
  res.end();
});

app.post('/json', (req, res) => {
  // ok: codewarden.javascript.code-injection
  const data = JSON.parse(req.body.payload);
  // ok: codewarden.javascript.code-injection
  setTimeout(() => console.log(data), 10);
  // ok: codewarden.javascript.code-injection
  const constant = eval('1 + 1');
  res.json({ data, constant });
});

app.get('/search', (req, res) => {
  // ruleid: codewarden.javascript.regex-injection
  const re = new RegExp(req.query.q, 'i');
  res.json({ hit: re.test('abc') });
});

app.get('/search-safe', (req, res) => {
  // ok: codewarden.javascript.regex-injection
  const re = new RegExp(_.escapeRegExp(req.query.q), 'i');
  // ok: codewarden.javascript.regex-injection
  const re2 = new RegExp(req.query.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  res.json({ hit: re.test('abc') && re2.test('abc') });
});

// ----------------------------------------------------------------------- path traversal

app.get('/files', (req, res) => {
  // ruleid: codewarden.javascript.path-traversal
  fs.readFile(path.join(__dirname, 'uploads', req.query.name), (err, data) => res.end(data));
});

app.get('/files/send', (req, res) => {
  // ruleid: codewarden.javascript.path-traversal
  res.sendFile(path.join(__dirname, 'public', req.params.file));
});

app.get('/files/send-root', (req, res) => {
  // ok: codewarden.javascript.path-traversal
  res.sendFile(req.params.file, { root: path.join(__dirname, 'public') });
});

app.get('/files/basename', (req, res) => {
  // ok: codewarden.javascript.path-traversal
  fs.readFile(path.join(__dirname, 'uploads', path.basename(req.query.name)), (err, data) =>
    res.end(data),
  );
});

app.get('/files/constant', (req, res) => {
  // ok: codewarden.javascript.path-traversal
  fs.readFile(path.join(__dirname, 'README.md'), (err, data) => res.end(data));
});

// ------------------------------------------------------------------------------- SSRF

app.get('/proxy', async (req, res) => {
  // ruleid: codewarden.javascript.ssrf
  const upstream = await fetch(req.query.url);
  res.status(upstream.status).end();
});

app.post('/webhook-test', async (req, res) => {
  // ruleid: codewarden.javascript.ssrf
  const reply = await axios.post(req.body.callbackUrl, { ping: true });
  res.json({ status: reply.status });
});

app.get('/avatar', (req, res) => {
  // ruleid: codewarden.javascript.ssrf
  http.get('http://' + req.query.host + '/avatar.png', (upstream) => upstream.pipe(res));
});

app.get('/user-proxy', async (req, res) => {
  // ok: codewarden.javascript.ssrf
  const reply = await axios.get(`https://api.example.test/users/${encodeURIComponent(req.params.id)}`);
  // ok: codewarden.javascript.ssrf
  const health = await fetch('https://api.example.test/health');
  res.json({ status: reply.status, health: health.status });
});

// ------------------------------------------------------------------------ open redirect

app.get('/login/done', (req, res) => {
  // ruleid: codewarden.javascript.open-redirect
  res.redirect(req.query.next);
});

app.get('/login/done-302', (req, res) => {
  // ruleid: codewarden.javascript.open-redirect
  res.redirect(302, req.query.returnTo);
});

app.get('/login/home', (req, res) => {
  // ok: codewarden.javascript.open-redirect
  res.redirect('/home');
  // ok: codewarden.javascript.open-redirect
  res.redirect('/search?q=' + encodeURIComponent(req.query.q));
});

// -------------------------------------------------------------------------- reflected XSS

app.get('/hello', (req, res) => {
  // ruleid: codewarden.javascript.reflected-xss
  res.send('<h1>Hello ' + req.query.name + '</h1>');
});

app.get('/hello-chained', (req, res) => {
  // ruleid: codewarden.javascript.reflected-xss
  res.status(200).send(`<p>${req.params.name}</p>`);
});

app.get('/hello-safe', (req, res) => {
  // ok: codewarden.javascript.reflected-xss
  res.send('<h1>Hello ' + escapeHtml(req.query.name) + '</h1>');
  // ok: codewarden.javascript.reflected-xss
  res.send({ greeting: req.query.name });
  // ok: codewarden.javascript.reflected-xss
  res.send(req.body);
});

app.get('/hello-text', (req, res) => {
  // ok: codewarden.javascript.reflected-xss
  res.type('text').send('Hello ' + req.query.name);
});

app.get('/hello-json', (req, res) => {
  // ok: codewarden.javascript.reflected-xss
  res.json({ greeting: 'Hello ' + req.query.name });
});

// ------------------------------------------------------------------------------ DOM XSS

function showGreeting() {
  const name = new URLSearchParams(window.location.search).get('name');
  // ruleid: codewarden.javascript.dom-xss
  document.getElementById('greeting').innerHTML = 'Hello ' + name;
  // ruleid: codewarden.javascript.dom-xss
  document.write(location.hash.slice(1));
}

function showGreetingSafely() {
  const name = new URLSearchParams(window.location.search).get('name');
  // ok: codewarden.javascript.dom-xss
  document.getElementById('greeting').textContent = 'Hello ' + name;
  // ok: codewarden.javascript.dom-xss
  document.getElementById('greeting').innerHTML = DOMPurify.sanitize('Hello ' + name);
  // ok: codewarden.javascript.dom-xss
  document.getElementById('banner').innerHTML = '<b>Welcome</b>';
}

function Comment({ comment }) {
  // ruleid: codewarden.javascript.react-dangerously-set-inner-html
  return <div className="comment" dangerouslySetInnerHTML={{ __html: comment.body }} />;
}

function SafeComment({ comment }) {
  // ok: codewarden.javascript.react-dangerously-set-inner-html
  return <div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(comment.body) }} />;
}

function Logo() {
  // ok: codewarden.javascript.react-dangerously-set-inner-html
  return <span dangerouslySetInnerHTML={{ __html: '<b>logo</b>' }} />;
}

// --------------------------------------------------------------------------- cryptography

function storePassword(user, password) {
  // ruleid: codewarden.javascript.weak-password-hash
  user.hash = crypto.createHash('md5').update(password).digest('hex');
}

app.post('/register', (req, res) => {
  // ruleid: codewarden.javascript.weak-password-hash
  const hash = crypto.createHash('sha256').update(req.body.password).digest('hex');
  res.json({ hash });
});

function etag(body) {
  // ok: codewarden.javascript.weak-password-hash
  return crypto.createHash('md5').update(body).digest('hex');
}

function encryptLegacy(text, passphrase) {
  // ruleid: codewarden.javascript.weak-cipher
  const cipher = crypto.createCipher('aes-256-cbc', passphrase);
  return cipher.update(text, 'utf8', 'hex') + cipher.final('hex');
}

function encryptEcb(text, key) {
  // ruleid: codewarden.javascript.weak-cipher
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  return cipher.update(text, 'utf8', 'hex') + cipher.final('hex');
}

function encryptGcm(text, key) {
  const iv = crypto.randomBytes(12);
  // ok: codewarden.javascript.weak-cipher
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  return cipher.update(text, 'utf8', 'hex') + cipher.final('hex');
}

function issueReset(user) {
  // ruleid: codewarden.javascript.insecure-random
  const resetToken = Math.random().toString(36).slice(2);
  user.resetToken = resetToken;
}

function generateSessionId() {
  // ruleid: codewarden.javascript.insecure-random
  return Math.random().toString(36).slice(2);
}

function animate() {
  // ok: codewarden.javascript.insecure-random
  const jitter = Math.random() * 100;
  // ok: codewarden.javascript.insecure-random
  const secretToken = crypto.randomBytes(32).toString('hex');
  return jitter + secretToken.length;
}

// ------------------------------------------------------------------------------------ JWT

function verifyAnyAlgorithm(token, key) {
  // ruleid: codewarden.javascript.jwt-none-algorithm
  return jwt.verify(token, key, { algorithms: ['HS256', 'none'] });
}

function verifyHs256(token, key) {
  // ok: codewarden.javascript.jwt-none-algorithm
  return jwt.verify(token, key, { algorithms: ['HS256'] });
}

function authenticate(req, res, next) {
  const claims = jwt.decode(req.get('authorization').slice(7));
  // ruleid: codewarden.javascript.jwt-decode-without-verify
  req.user = claims;
  next();
}

function authenticateProperly(req, res, next) {
  const header = jwt.decode(req.get('authorization').slice(7), { complete: true }).header;
  const claims = jwt.verify(req.get('authorization').slice(7), keys[header.kid], {
    algorithms: ['RS256'],
  });
  // ok: codewarden.javascript.jwt-decode-without-verify
  req.user = claims;
  next();
}

function verifyDefault(token, publicKey) {
  // ruleid: codewarden.javascript.jwt-verify-without-algorithms
  return jwt.verify(token, publicKey);
}

function verifyWithOptions(token, publicKey) {
  // ok: codewarden.javascript.jwt-verify-without-algorithms
  return jwt.verify(token, publicKey, { algorithms: ['RS256'], audience: 'api' });
}

function signLiteral(user) {
  // ruleid: codewarden.javascript.hardcoded-jwt-secret
  return jwt.sign({ sub: user.id }, 'change me', { algorithm: 'HS256' });
}

function signFallback(user) {
  // ruleid: codewarden.javascript.hardcoded-jwt-secret
  return jwt.sign({ sub: user.id }, process.env.JWT_SECRET || 'dev only', { algorithm: 'HS256' });
}

function signFromEnvironment(user) {
  // ok: codewarden.javascript.hardcoded-jwt-secret
  return jwt.sign({ sub: user.id }, process.env.JWT_SECRET, { algorithm: 'HS256' });
}

// ruleid: codewarden.javascript.hardcoded-jwt-secret
app.use(session({ secret: 'keyboard cat', resave: false, saveUninitialized: false }));
// ok: codewarden.javascript.hardcoded-jwt-secret
app.use(session({ secret: process.env.SESSION_SECRET, resave: false, saveUninitialized: false }));
// ruleid: codewarden.javascript.hardcoded-jwt-secret
app.use(cookieParser('not so secret'));

// -------------------------------------------------------------------------------- cookies

app.post('/login', (req, res) => {
  // ruleid: codewarden.javascript.insecure-cookie
  res.cookie('session', createSession(req.body.user), { secure: true });
  // ruleid: codewarden.javascript.insecure-cookie
  res.cookie('authToken', createSession(req.body.user));
  // ok: codewarden.javascript.insecure-cookie
  res.cookie('sessionId', createSession(req.body.user), { httpOnly: true, secure: true });
  // ok: codewarden.javascript.insecure-cookie
  res.cookie('theme', 'dark');
  res.end();
});

// ----------------------------------------------------------------------------------- CORS

// ruleid: codewarden.javascript.cors-credentials-any-origin
app.use(cors({ origin: true, credentials: true }));
// ruleid: codewarden.javascript.cors-credentials-any-origin
app.use(cors({ credentials: true, origin: '*' }));
// ok: codewarden.javascript.cors-credentials-any-origin
app.use(cors({ origin: ['https://app.example.test'], credentials: true }));
// ok: codewarden.javascript.cors-credentials-any-origin
app.use(cors({ origin: '*' }));

app.use((req, res, next) => {
  // ruleid: codewarden.javascript.cors-credentials-any-origin
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  next();
});

// ------------------------------------------------------------------- prototype pollution

app.post('/settings', (req, res) => {
  const settings = {};
  // ruleid: codewarden.javascript.prototype-pollution
  settings[req.body.section][req.body.key] = req.body.value;
  res.json(settings);
});

app.post('/settings-safe', (req, res) => {
  const settings = { theme: {} };
  // ok: codewarden.javascript.prototype-pollution
  settings.theme[req.body.key] = req.body.value;
  res.json(settings);
});

function merge(target, source) {
  for (const key in source) {
    if (typeof source[key] === 'object') {
      if (!target[key]) target[key] = {};
      // ruleid: codewarden.javascript.prototype-pollution-merge
      merge(target[key], source[key]);
    } else {
      target[key] = source[key];
    }
  }
  return target;
}

function safeMerge(target, source) {
  for (const key in source) {
    if (key === '__proto__' || key === 'constructor') continue;
    if (typeof source[key] === 'object') {
      if (!target[key]) target[key] = {};
      // ok: codewarden.javascript.prototype-pollution-merge
      safeMerge(target[key], source[key]);
    } else {
      target[key] = source[key];
    }
  }
  return target;
}

// ------------------------------------------------------------------------------------ XXE

app.post('/xml', (req, res) => {
  // ruleid: codewarden.javascript.xxe-libxml-noent
  const doc = libxmljs.parseXml(req.body.xml, { noblanks: true, noent: true });
  // ok: codewarden.javascript.xxe-libxml-noent
  const safe = libxmljs.parseXml(req.body.xml, { noblanks: true });
  res.json({ root: doc.root().name(), safe: safe.root().name() });
});

// ------------------------------------------------------------------------------------ TLS

// ruleid: codewarden.javascript.tls-verification-disabled
const insecureAgent = new https.Agent({ rejectUnauthorized: false });
// ok: codewarden.javascript.tls-verification-disabled
const strictAgent = new https.Agent({ rejectUnauthorized: true, ca: privateCa });
// ruleid: codewarden.javascript.tls-verification-disabled
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

app.listen(3000);
