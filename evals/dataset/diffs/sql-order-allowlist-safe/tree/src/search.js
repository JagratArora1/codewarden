'use strict';
const express = require('express');
const db = require('./db');
const app = express();

const SORT_COLUMNS = { newest: 'created_at', price: 'price', name: 'name' };

app.get('/search', async (req, res) => {
  const column = SORT_COLUMNS[req.query.sort] ?? 'created_at';
  res.json(await db.query('SELECT * FROM items ORDER BY ' + column));
});

module.exports = app;
