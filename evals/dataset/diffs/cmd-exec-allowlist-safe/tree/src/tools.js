'use strict';
const express = require('express');
const { exec, execSync } = require('node:child_process');
const app = express();

const COMMANDS = { uptime: 'uptime', disk: 'df -h' };

app.get('/tools/:name', (req, res) => {
  const command = COMMANDS[req.params.name];
  if (command === undefined) return res.status(404).end();
  res.type('text').send(execSync(command).toString());
});

module.exports = app;
