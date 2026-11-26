'use strict';
const express = require('express');
const db = require('./db');
const app = express();

const TABLE = 'monthly_reports';

app.get('/reports', async (req, res) => {
  res.json(await db.query('SELECT * FROM ' + TABLE + ' WHERE year = $1', [req.query.year]));
});

module.exports = app;
