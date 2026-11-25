'use strict';
const express = require('express');
const db = require('./db');
const app = express();

app.post('/orders/search', async (req, res) => {
  const sql = `SELECT * FROM orders WHERE status = '${req.body.status}' ORDER BY created_at`;
  res.json(await db.query(sql));
});

module.exports = app;
