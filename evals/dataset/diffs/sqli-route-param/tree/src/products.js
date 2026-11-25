'use strict';
const express = require('express');
const db = require('./db');
const app = express();

app.get('/products/:id', async (req, res) => {
  const product = await db.query('SELECT * FROM products WHERE id = ' + req.params.id);
  res.json(product);
});

module.exports = app;
