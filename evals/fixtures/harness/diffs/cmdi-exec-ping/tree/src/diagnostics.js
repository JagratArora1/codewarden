'use strict';
const express = require('express');
const { exec, execSync } = require('node:child_process');
const app = express();

app.get('/ping', (req, res) => {
  exec('ping -c 1 ' + req.query.host, (error, stdout) => {
    res.type('text').send(error ? 'unreachable' : stdout);
  });
});

module.exports = app;
