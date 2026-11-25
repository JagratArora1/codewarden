'use strict';
const express = require('express');
const { exec, execSync } = require('node:child_process');
const app = express();

app.post('/thumbnail', (req, res) => {
  execSync(`convert uploads/${req.body.file} -resize 64x64 thumbs/${req.body.file}`);
  res.status(204).end();
});

module.exports = app;
