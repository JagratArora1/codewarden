'use strict';
const express = require('express');
const db = require('./db');
const app = express();

app.get('/users', async (req, res) => {
  const rows = await db.query("SELECT * FROM users WHERE name = '" + req.query.name + "'");
  res.json(rows);
});

module.exports = app;
