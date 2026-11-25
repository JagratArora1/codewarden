'use strict';
const express = require('express');
const _ = require('lodash');
const app = express();

app.post('/greeting', (req, res) => {
  const render = _.template(req.body.template);
  res.send(render({ name: 'world' }));
});

module.exports = app;
